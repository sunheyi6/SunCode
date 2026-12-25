import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AssistantMessageEvent,
  ProviderResponse,
  ThinkingContent,
} from '@earendil-works/pi-ai';
import { MAX_TURNS } from '@shared/constants';
import { sanitizeStructuredMessageLeak } from '@shared/finalization';
import {
  hasMalformedToolCallMarkup,
  stripMalformedToolCallMarkup,
} from '@shared/malformed-tool-calls';
import { getProviderHeaders } from '@shared/provider-headers';
import type {
  AppSettings,
  ContentBlock,
  MemoryEntry,
  Message,
  RunEvent,
  StopHookRegistry,
  StreamEvent,
  TaskPlan,
  TaskStep,
  ToolCallContent,
  ToolDefinition,
  ToolResult,
  UiLanguage,
} from '@shared/types';

import type { Tool } from '../tools/types';
import { DiagLogger } from '../utils/diag-logger';

// ===== Helpers =====
import { getAgentDataSubdir } from './agent-data-dir';
import {
  createCompletionGateState,
  evaluateCompletionGate,
  isCompletionGateEnabled,
  markCompletionGateRepairUsed,
  rebuildCompletionGateFromEvidence,
  updateCompletionGateFromEvidence,
} from './completion-gate';
import { quickMatchLesson } from './lessons';
import {
  captureProviderResponse,
  type ProviderResponseTelemetry,
} from './model-request-observability';
import { buildStructuredTaskPrompt, buildStructuredTextMessage } from './model-structured-content';
import { createProgressGuardState, updateSimpleTaskProgressGuard } from './progress-guard';
import { prepareProjectKnowledge } from './project-knowledge';
import {
  applySemanticProjection,
  buildSemanticCompactRequest,
  createSemanticProjection,
  selectSemanticCompactCandidate,
} from './semantic-compact';
import { handleStream } from './stream-handler';
import {
  getStreamRetryDelayMs,
  isAbortLikeError,
  isRetryableModelStreamError,
  STREAM_MAX_RETRIES,
  waitForStreamRetry,
} from './stream-retry';
import { StreamingToolExecutor } from './streaming-executor';
import { buildSystemPrompt } from './system-prompt';
import { isSimpleTask } from './task-policy';
import { executeTools } from './tool-executor';
import { formatToolResultForModel } from './tool-result-content';
import { computeNeedsFollowUp } from './turn-decision';
import {
  collectArchiveLinksFromMessages,
  projectToolResultsToEvidence,
  TurnEvidenceBuffer,
} from './turn-evidence';
import { resolveTurnEvidencePath } from './turn-evidence-store';

const TRACE_MESSAGE_CONTENT_LIMIT = 20_000;

/** Context passed to prepareNextTurn so implementors can trim or adjust. */
export interface PrepareNextTurnContext {
  assistantText: string;
  thinkingText: string;
  toolResults: ToolResult[];
  contextMessages: Message[];
  turnCount: number;
  maxTurns: number;
  /** Model's maximum context window size (tokens). Available for budget decisions. */
  modelContextWindow?: number;
}

export interface AgentLoopInput {
  model: unknown; // pi-ai Model type
  messages: Message[];
  tools: Tool[];
  settings: AppSettings;
  workingDir: string;
  skillsContent: string;
  /** Combined project instructions and global ~/.suncode/AGENTS.md instructions. */
  agentsMdContent?: string;
  /** Auto-generated memories from prior sessions. */
  memoryContent?: string;
  /** Retrieved memory entries for UI display. */
  memoryEntries?: MemoryEntry[];
  /** Retrieved failure lessons relevant to this request. */
  relevantLessonsContent?: string;
  /** User-facing response language derived from the current user prompt. */
  responseLanguage?: UiLanguage;
  abortSignal: AbortSignal;
  /** Unique identifier for this run (used for event logging). */
  runId: string;
  /** Stable session identifier for prompt cache affinity. */
  sessionId: string;
  onStream: (event: StreamEvent) => void;
  onToolStart: (toolCall: ToolCallContent) => void;
  onToolEnd: (result: ToolResult) => void;
  onToolProgress: (toolCallId: string, output: string) => void;
  /** Callback for recording run lifecycle events (turns, tools, etc.). */
  onRunEvent: (event: RunEvent) => void;
  initialTurnCount: number;
  /** Optional hook called after each intermediate turn. Can trim context or return
   *  new settings for the next turn (e.g. switch model, adjust thinking). */
  prepareNextTurn?: (ctx: PrepareNextTurnContext) => PrepareNextTurnResult | undefined;
  /** Stop hook registry for post-turn checks (verification, safety, etc.). */
  stopHooks?: StopHookRegistry;
  /** Whether there is pending user input that was queued while the agent was running. */
  hasPendingInput?: boolean;
  /** Drain mid-run guidance prompts queued via Agent.injectGuidance(). Returns
   *  user messages to append to contextMessages so the next model turn sees
   *  them. Called at each turn boundary; never aborts the run. */
  drainGuidance?: () => Message[];
  /** Optional test seam: inject a custom stream function instead of
   *  dynamically importing pi-ai's streamSimple. Production code leaves this
   *  unset so the real pi-ai path is used. */
  streamImpl?: (
    model: unknown,
    context: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => AsyncIterable<AssistantMessageEvent>;
  /** Optional logger created before run preflight so auxiliary calls share one timeline. */
  diag?: DiagLogger;
  /** Optional callback fired on each turn_start to keep external state in sync.
   *  tokenUsage is the accumulated token count for the current run so far. */
  onTurnStart?: (
    turnCount: number,
    maxTurns: number,
    tokenUsage: { input: number; output: number; total: number },
  ) => void;
}

export interface PrepareNextTurnResult {
  /** Replacement messages for the next turn (e.g. after compaction). */
  contextMessages?: Message[];
}

export interface AgentLoopResult {
  finalMessage: Message;
  turnCount: number;
  tokenUsage: { input: number; output: number; total: number };
  /** Structured decision about why the loop terminated. */
  decision: { decision: string; reason: string; taxonomy?: string };
}

function getModelApiKey(model: unknown): string | undefined {
  if (typeof model !== 'object' || model === null || !('apiKey' in model)) {
    return undefined;
  }
  const apiKey = (model as { apiKey?: unknown }).apiKey;
  return typeof apiKey === 'string' && apiKey.trim() ? apiKey : undefined;
}

/**
 * Core agent loop: prompt → LLM stream → tool execution → repeat.
 *
 * Termination is driven by the model's natural stop signals:
 * - Model called tools → execute them, then continue
 * - Model called task_complete → explicit stop signal
 * - Model produced only text → natural stop, no follow-up needed
 * - Max turns / abort → stop
 *
 * No text markers (## 最终结果, [STATUS:N]) are required or checked.
 * Follows pi-agent-core's approach: trust the model's stopReason.
 */
export async function runAgentLoop(input: AgentLoopInput): Promise<AgentLoopResult> {
  const {
    model,
    messages: initialMessages,
    tools,
    settings,
    workingDir,
    skillsContent,
    agentsMdContent,
    memoryContent,
    relevantLessonsContent,
    responseLanguage,
    abortSignal,
    runId,
    sessionId,
    onStream,
    onToolStart,
    onToolEnd,
    onToolProgress,
    onRunEvent,
    initialTurnCount,
    prepareNextTurn,
    stopHooks,
    hasPendingInput: inputHasPending,
  } = input;

  if (!model) {
    throw new Error('未配置模型。请在设置中选择一个模型并配置 API Key。');
  }

  const streamSimpleFn: (
    model: unknown,
    context: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => AsyncIterable<AssistantMessageEvent> =
    input.streamImpl ??
    (await (async () => {
      try {
        const pi = await import('@earendil-works/pi-ai/compat');
        const fn = pi.streamSimple as unknown as typeof streamSimpleFn;
        if (!fn) {
          throw new Error('streamSimple not found in pi-ai exports');
        }
        return fn;
      } catch (importErr) {
        console.error('[AgentLoop] Failed to import pi-ai:', importErr);
        throw new Error(
          `无法加载 AI 库：${(importErr as Error).message}。请确保已安装 @earendil-works/pi-ai。`,
        );
      }
    })());

  const contextMessages: Message[] = [...initialMessages];
  const headAnchor = [...contextMessages].reverse().find((message) => message.role === 'user');
  const latestUserPrompt = headAnchor ? getMessageTextContent(headAnchor) : '';
  const guardSimpleTask = isSimpleTask(latestUserPrompt);
  let progressGuardState = createProgressGuardState();
  let completionGateState = createCompletionGateState();
  const completionGateActive = isCompletionGateEnabled(settings);
  const configuredLoopTurnLimit = settings.maxTurns || MAX_TURNS;
  let loopTurnLimit = configuredLoopTurnLimit;
  let shadowCoveredThrough: Message | undefined;
  let turnCount = initialTurnCount;
  const MAX_MALFORMED_TOOL_REPAIRS = 2;
  const MAX_EMPTY_TURN_REPAIRS = 1;
  let malformedToolRepairCount = 0;
  let emptyTurnRepairCount = 0;
  const tokenUsage = { input: 0, output: 0, total: 0 };
  const turnEvidencePath = resolveTurnEvidencePath({ workingDir, sessionId, runId });
  const turnEvidence = new TurnEvidenceBuffer({
    storePath: turnEvidencePath,
    seedFromStore: true,
  });
  const projectKnowledge = prepareProjectKnowledge({ workingDir, sessionId, settings });

  // Diagnostic logger: persists to .suncode/diagnostics/<runId>.log
  const diag = input.diag ?? new DiagLogger(workingDir, runId);
  diag.enter(
    'RUN',
    `model=${settings.activeProvider}/${settings.activeModel} tools=${tools.length} maxTurns=${loopTurnLimit}`,
  );

  let lastSystemPrompt = '';

  // Accumulate the latest 📋 plan block across turns. Each turn's assistantText
  // is single-turn only, so without accumulation the final message would only
  // carry the last turn's text — losing the plan when the last turn has no 📋
  // marker. We keep the most recent plan block (execution plan or progress
  // update) so it can be attached to the final message for the renderer.
  let accumulatedPlanBlock = '';
  let accumulatedPlanTaskType: TaskPlan['taskType'] = 'execution';

  console.log(
    `[AgentLoop] Starting with model=${settings.activeProvider}/${settings.activeModel}, tools=${tools.length}`,
  );

  // Main loop
  while (turnCount < loopTurnLimit) {
    if (abortSignal.aborted) {
      const err = new Error('已中止') as Error & { name: string };
      err.name = 'AbortError';
      throw err;
    }

    turnCount++;
    console.log(`[AgentLoop] Turn ${turnCount}/${loopTurnLimit}`);
    diag.enter('TURN', `${turnCount}/${loopTurnLimit}`, {
      msgs: contextMessages.length,
    });
    onStream({ type: 'turn_start', turnCount, maxTurns: loopTurnLimit });
    onRunEvent({ type: 'turn_started', runId, turnNumber: turnCount, timestamp: '' });
    input.onTurnStart?.(turnCount, loopTurnLimit, { ...tokenUsage });

    // Drain mid-run guidance: each queued guidance becomes a user message in
    // contextMessages so this turn's model request sees it. The agent also
    // appends it to this.messages (cross-run history + persistence source).
    // Draining here means guidance injected during the previous turn (or
    // before the run started) takes effect on this turn — immediately, with
    // no abort/restart. (See the second drain point at the stop decision for
    // guidance arriving during a would-be final turn.)
    const drainedGuidance = input.drainGuidance?.() ?? [];
    for (const g of drainedGuidance) {
      contextMessages.push(g);
      const gText = getMessageTextContent(g);
      onStream({ type: 'guidance_injected', text: gText });
      onRunEvent({ type: 'guidance_injected', runId, text: gText, timestamp: '' });
    }

    try {
      const effectiveTools = tools;
      const toolDefs = effectiveTools.map((t) => t.getDefinition());
      const turnEvidenceContent = turnEvidence.formatPromptWindow();
      const systemPrompt = buildSystemPrompt({
        workingDir,
        tools: toolDefs,
        skillsContent,
        permissionMode: 'full_access',
        agentsMdContent,
        memoryContent,
        relevantLessonsContent,
        turnEvidenceContent: turnEvidenceContent || undefined,
        responseLanguage,
        projectKnowledge,
      });
      if (systemPrompt !== lastSystemPrompt) {
        if (contextMessages[0]?.role === 'system') {
          contextMessages[0] = { role: 'system', content: systemPrompt };
        } else {
          contextMessages.unshift({ role: 'system', content: systemPrompt });
        }
        lastSystemPrompt = systemPrompt;
        onStream({ type: 'system_prompt', systemPrompt });
      }

      // Build context for pi-ai
      const piContext = {
        systemPrompt,
        messages: contextMessages.filter((m) => m.role !== 'system').map(convertMessage),
        tools: toolDefs.map(convertToolDef),
      };

      console.log(
        `[AgentLoop] Turn ${turnCount} calling LLM: ${piContext.messages.length} msgs` +
          ` (${systemPrompt.length} sys, ~${Math.round(systemPrompt.length / 3.5)} tokens)` +
          ` | tools=${toolDefs.length} | session=${sessionId.slice(0, 8)}`,
      );
      diag.enter('LLM', `call`, {
        msgs: piContext.messages.length,
        sysTokens: Math.round(systemPrompt.length / 3.5),
        tools: toolDefs.length,
      });

      // Log the last 2 non-system messages
      const lastMsgsForLog = contextMessages.filter((m) => m.role !== 'system').slice(-3);
      for (let mi = 0; mi < lastMsgsForLog.length; mi++) {
        const m = lastMsgsForLog[mi];
        const contentStr = getMessageTextContent(m);
        diag.log('LLM_REQUEST_INPUT', `[msg-${mi}] role=${m.role} len=${contentStr.length}`, {
          content: contentStr,
        });
      }

      // Capture request message summaries for turn_detail event
      const requestMsgSummaries = lastMsgsForLog.map((m) => {
        const contentStr = getModelMessageTraceContent(m);
        return {
          role: m.role,
          length: contentStr.length,
          preview: contentStr.slice(0, 200),
          content: truncateTraceContent(contentStr),
        };
      });

      // Call the LLM with real token-by-token streaming + prompt caching.
      // Transient transport failures (dropped streaming connection, 429/5xx) are
      // retried on the same context instead of aborting the whole run.
      const requestStartTime = Date.now();
      let streamResult: Awaited<ReturnType<typeof handleStream>> | undefined;
      let streamingExecutor: StreamingToolExecutor | undefined;
      const maxStreamAttempts = STREAM_MAX_RETRIES + 1;

      for (let requestAttempt = 1; requestAttempt <= maxStreamAttempts; requestAttempt++) {
        let providerResponseTelemetry: ProviderResponseTelemetry | undefined;

        if (requestAttempt > 1) {
          onStream({ type: 'message_start' });
        }

        onRunEvent({
          type: 'model_request_started',
          runId,
          turnNumber: turnCount,
          attempt: requestAttempt,
          provider: settings.activeProvider,
          model: settings.activeModel,
          requestKind: 'main',
          timestamp: '',
        });

        // ===== Streaming Tool Pre-Executor =====
        // Create executor that can start read-only tools during LLM streaming
        const attemptExecutor = new StreamingToolExecutor(effectiveTools, {
          runId,
          onToolStart,
          onToolEnd,
          onToolProgress: (toolCallId, output) => onToolProgress(toolCallId, output),
          onRunEvent: (event) => onRunEvent(event),
        });
        streamingExecutor = attemptExecutor;

        try {
          const stream = streamSimpleFn(model, piContext, {
            reasoning: settings.thinkingLevel,
            signal: abortSignal,
            cacheRetention: 'long',
            sessionId,
            apiKey: getModelApiKey(model),
            headers: getProviderHeaders(model, sessionId),
            onResponse: (response: ProviderResponse) => {
              providerResponseTelemetry = captureProviderResponse(response, requestStartTime);
              const telemetry = providerResponseTelemetry;
              diag.milestone('LLM_HTTP', 'response_received', { ...telemetry });
              onRunEvent({
                type: 'model_response_received',
                runId,
                turnNumber: turnCount,
                attempt: requestAttempt,
                provider: settings.activeProvider,
                model: settings.activeModel,
                requestKind: 'main',
                responseHeadersLatencyMs: telemetry.headersLatencyMs,
                providerStatus: telemetry.status,
                providerRequestId: telemetry.requestId,
                serverTiming: telemetry.serverTiming,
                upstreamServiceTimeMs: telemetry.upstreamServiceTimeMs,
                timestamp: '',
              });
            },
          });

          streamResult = await handleStream({
            stream,
            onStream,
            onRunEvent: (event) => onRunEvent(event),
            diag,
            settings: settings,
            systemPrompt,
            runId,
            turnCount,
            requestAttempt,
            requestStartTime,
            requestMsgSummaries,
            getProviderResponseTelemetry: () => providerResponseTelemetry,
            // Pre-execute read-only tools as soon as their blocks are complete
            onToolCallComplete: (tc) => attemptExecutor.onToolCallComplete(tc),
          });
          break;
        } catch (streamError) {
          const canRetry =
            !abortSignal.aborted &&
            !isAbortLikeError(streamError) &&
            isRetryableModelStreamError(streamError) &&
            requestAttempt < maxStreamAttempts;
          if (!canRetry) {
            throw streamError;
          }
          const delayMs = getStreamRetryDelayMs(requestAttempt);
          const errMsg = streamError instanceof Error ? streamError.message : String(streamError);
          console.warn(
            `[AgentLoop] Model stream error (attempt ${requestAttempt}/${maxStreamAttempts}): ${errMsg}; retrying in ${delayMs}ms`,
          );
          diag.milestone('LLM_RETRY', `attempt ${requestAttempt} failed`, {
            error: errMsg,
            delayMs,
            nextAttempt: requestAttempt + 1,
          });
          await waitForStreamRetry(delayMs, abortSignal);
        }
      }
      if (!streamResult) {
        throw new Error('LLM stream failed without a result');
      }

      let { assistantText: rawAssistantText, thinkingText, toolCalls: rawToolCalls } = streamResult;
      tokenUsage.input += streamResult.tokenUsage.input;
      tokenUsage.output += streamResult.tokenUsage.output;
      tokenUsage.total += streamResult.tokenUsage.total;

      // Persist task plan to disk in real-time if 📋 marker is present
      maybeSaveTurnPlan(rawAssistantText, workingDir, sessionId);

      // Accumulate the latest plan block across turns so the final message
      // carries the plan even when the last turn has no 📋 marker.
      const planBlock = extractPlanBlock(rawAssistantText);
      if (planBlock) {
        accumulatedPlanBlock = planBlock.text;
        accumulatedPlanTaskType = planBlock.taskType;
      }

      // ===== Defensive parse: extract tool calls from suncode.message JSON in text =====
      // Some providers (DeepSeek) may output tool calls as JSON inside the text content
      // instead of using the API's native tool_calls field. This fallback catches those.
      let assistantText = rawAssistantText;
      let toolCalls = rawToolCalls;
      if (toolCalls.length === 0 && assistantText) {
        const recovered = tryParseToolCallsFromText(assistantText);
        if (recovered) {
          toolCalls = recovered.toolCalls;
          assistantText = recovered.cleanedText;
          console.log(
            `[AgentLoop] Recovered ${toolCalls.length} tool calls from suncode.message text (fallback parse)`,
          );
          diag.milestone('RECOVERY', 'tool_calls_from_text', { count: toolCalls.length });
        }
      }
      assistantText = sanitizeStructuredMessageLeak(assistantText);

      // Malformed native tool-call markup (e.g. DeepSeek <｜DSML｜ calls>) or an
      // empty final turn must not be treated as task completion.
      const malformedToolMarkup =
        toolCalls.length === 0 &&
        (hasMalformedToolCallMarkup(rawAssistantText) ||
          hasMalformedToolCallMarkup(assistantText) ||
          hasMalformedToolCallMarkup(thinkingText));
      if (malformedToolMarkup) {
        assistantText = stripMalformedToolCallMarkup(assistantText);
        thinkingText = stripMalformedToolCallMarkup(thinkingText);
      }
      const emptyAssistantTurn = toolCalls.length === 0 && assistantText.trim().length === 0;

      // ===== Turn Decision =====
      // Compute whether we need another turn based on tool calls and signals.
      const { decision: turnDecision } = computeNeedsFollowUp({
        toolCalls: toolCalls,
        hasPendingInput: Boolean(inputHasPending),
        isMaxTurnsReached: turnCount >= loopTurnLimit,
        isAborted: false,
        assistantText,
        hasTaskComplete: false,
      });
      console.log(
        `[AgentLoop] Turn ${turnCount} decision: ${turnDecision.decision}` +
          ` (reason=${turnDecision.reason}, tools=${toolCalls.length},` +
          ` textLen=${assistantText.length})`,
      );
      diag.milestone('DECISION', `${turnDecision.decision}`, {
        reason: turnDecision.reason,
        tools: toolCalls.length,
        textLen: assistantText.length,
        assistantTextPreview: assistantText.slice(0, 500),
      });

      // Repair abnormal natural stops before finalizing: malformed tool-call
      // markup leaked as text (no tool ran) or a completely empty reply.
      const isNaturalStop =
        turnDecision.decision === 'stop' && turnDecision.reason === 'no_follow_up';
      const needsMalformedRepair =
        isNaturalStop &&
        malformedToolMarkup &&
        malformedToolRepairCount < MAX_MALFORMED_TOOL_REPAIRS;
      const needsEmptyRepair =
        isNaturalStop &&
        !malformedToolMarkup &&
        emptyAssistantTurn &&
        emptyTurnRepairCount < MAX_EMPTY_TURN_REPAIRS;
      if (needsMalformedRepair || needsEmptyRepair) {
        let guidanceText: string;
        if (needsMalformedRepair) {
          malformedToolRepairCount += 1;
          guidanceText =
            '[运行时校验] 你上一条回复把工具调用写成了普通文本（出现 <｜DSML｜> 原始标记），系统没有执行任何工具。请不要输出 <｜DSML｜> 标记或 suncode.message JSON，改用标准工具调用重新发起你需要的操作，然后继续完成任务。';
        } else {
          emptyTurnRepairCount += 1;
          guidanceText =
            '[运行时校验] 你上一条回复既没有正文也没有调用任何工具，任务可能尚未完成。请继续：检查当前进度，完成剩余工作，并用工具验证结果后再给出最终总结。';
        }
        const repairBlocks: ContentBlock[] = [];
        if (thinkingText) repairBlocks.push({ type: 'thinking', text: thinkingText });
        repairBlocks.push({ type: 'text', text: assistantText });
        contextMessages.push({ role: 'assistant', content: repairBlocks, toolCalls: [] });
        contextMessages.push({ role: 'user', content: guidanceText });
        onStream({ type: 'guidance_injected', text: guidanceText });
        onRunEvent({ type: 'guidance_injected', runId, text: guidanceText, timestamp: '' });
        onStream({ type: 'turn_end', turnCount, hasToolCalls: false });
        onRunEvent({
          type: 'turn_completed',
          runId,
          turnNumber: turnCount,
          hasToolCalls: false,
          timestamp: '',
        });
        loopTurnLimit = Math.max(loopTurnLimit, Math.min(configuredLoopTurnLimit, turnCount + 2));
        diag.milestone(
          'RECOVERY',
          needsMalformedRepair ? 'malformed_tool_call_repair' : 'empty_turn_repair',
          { turnCount, malformedToolMarkup },
        );
        console.log(
          `[AgentLoop] Repair injected: ${needsMalformedRepair ? 'malformed tool-call markup' : 'empty assistant turn'} (turn ${turnCount})`,
        );
        continue;
      }

      // Stop decision — model finished its turn naturally
      if (turnDecision.decision === 'stop') {
        console.log(
          `[AgentLoop] Stop decision: reason=${turnDecision.reason}, taxonomy=${turnDecision.taxonomy || 'none'}`,
        );

        // Push current assistant message before finalizing
        const interimBlocks: ContentBlock[] = [];
        if (thinkingText) interimBlocks.push({ type: 'thinking', text: thinkingText });
        if (assistantText) interimBlocks.push({ type: 'text', text: assistantText });
        else interimBlocks.push({ type: 'text', text: '处理中...' });
        contextMessages.push({ role: 'assistant', content: interimBlocks, toolCalls });

        // Guidance injected during this would-be final turn: don't finalize —
        // drain it, append to context, and continue for another turn so the
        // model addresses the guidance. The just-streamed assistant turn above
        // stays in history (不篡改历史); only subsequent output follows it.
        const edgeGuidance = input.drainGuidance?.() ?? [];
        if (edgeGuidance.length > 0) {
          for (const g of edgeGuidance) {
            contextMessages.push(g);
            const gText = getMessageTextContent(g);
            onStream({ type: 'guidance_injected', text: gText });
            onRunEvent({ type: 'guidance_injected', runId, text: gText, timestamp: '' });
          }
          onStream({ type: 'turn_end', turnCount, hasToolCalls: false });
          onRunEvent({
            type: 'turn_completed',
            runId,
            turnNumber: turnCount,
            hasToolCalls: false,
            timestamp: '',
          });
          continue;
        }

        // Run stop hooks before finalizing (safety checks)
        if (stopHooks) {
          const hookResult = await stopHooks.runAll({
            assistantText,
            thinkingText,
            toolCalls,
            toolResults: [],
            turnCount,
            maxTurns: loopTurnLimit,
            tokenUsage,
            completionGateHandledByLoop: completionGateActive,
          });

          if (hookResult.shouldStop) {
            const mergedText = mergeThinkingIntoAnswer(assistantText, thinkingText);
            onStream({
              type: 'message_end',
              data: {
                text: mergedText,
                thinking: thinkingText,
                toolCalls: [...toolCalls],
                isFinished: true,
              },
            });
            onStream({ type: 'turn_end', turnCount, hasToolCalls: false });
            onRunEvent({
              type: 'turn_completed',
              runId,
              turnNumber: turnCount,
              hasToolCalls: false,
              timestamp: '',
              taxonomy: 'blocked',
            });

            const contentBlocks: Array<
              { type: 'thinking'; text: string } | { type: 'text'; text: string }
            > = [];
            if (thinkingText) contentBlocks.push({ type: 'thinking', text: thinkingText });
            contentBlocks.push({ type: 'text', text: mergedText });

            return {
              finalMessage: {
                role: 'assistant',
                content: contentBlocks,
                taskPlan: buildAccumulatedTaskPlan(accumulatedPlanBlock, accumulatedPlanTaskType),
                memoryReferences: input.memoryEntries,
              },
              turnCount,
              tokenUsage,
              decision: { decision: 'stop', reason: 'blocked', taxonomy: 'blocked' },
            };
          }

          if (hookResult.shouldBlock && hookResult.continuationPrompt) {
            contextMessages.push({
              role: 'assistant',
              content: [{ type: 'text', text: assistantText || '处理中...' }],
            });
            contextMessages.push({
              role: 'user',
              content: hookResult.continuationPrompt,
            });
            onStream({ type: 'turn_end', turnCount, hasToolCalls: false });
            onRunEvent({
              type: 'turn_completed',
              runId,
              turnNumber: turnCount,
              hasToolCalls: false,
              timestamp: '',
            });
            continue;
          }
        }

        // Completion gate: after material edits, require real verification evidence
        // from TurnEvidence (bash exit 0 on typecheck/lint/test). At most one repair turn.
        if (completionGateActive) {
          completionGateState = rebuildCompletionGateFromEvidence(
            completionGateState,
            turnEvidence.all(),
          );
          const gateDecision = evaluateCompletionGate(completionGateState);
          if (gateDecision.action === 'repair') {
            completionGateState = markCompletionGateRepairUsed(completionGateState);
            console.log(
              `[AgentLoop] Completion gate repair ${gateDecision.attempt}/${gateDecision.maxAttempts}: ${gateDecision.reason}`,
            );
            diag.milestone('COMPLETION_GATE', 'repair', {
              attempt: gateDecision.attempt,
              maxAttempts: gateDecision.maxAttempts,
              reason: gateDecision.reason,
            });
            contextMessages.push({
              role: 'user',
              content: gateDecision.prompt,
            });
            onStream({ type: 'guidance_injected', text: gateDecision.prompt });
            onRunEvent({
              type: 'completion_gate_blocked',
              runId,
              reason: gateDecision.reason,
              attempt: gateDecision.attempt,
              maxAttempts: gateDecision.maxAttempts,
              timestamp: '',
            });
            onRunEvent({
              type: 'guidance_injected',
              runId,
              text: gateDecision.prompt,
              timestamp: '',
            });
            // Leave room for one verification + answer turn.
            loopTurnLimit = Math.max(
              loopTurnLimit,
              Math.min(configuredLoopTurnLimit, turnCount + 2),
            );
            onStream({ type: 'turn_end', turnCount, hasToolCalls: false });
            onRunEvent({
              type: 'turn_completed',
              runId,
              turnNumber: turnCount,
              hasToolCalls: false,
              timestamp: '',
            });
            continue;
          }
        }

        // Normal stop — model finished naturally
        const displayText = mergeThinkingIntoAnswer(assistantText, thinkingText);

        onStream({
          type: 'message_end',
          data: {
            text: displayText,
            thinking: thinkingText,
            toolCalls: [...toolCalls],
            isFinished: true,
            memoryReferences: input.memoryEntries,
          },
        });
        onStream({ type: 'turn_end', turnCount, hasToolCalls: toolCalls.length > 0 });
        onRunEvent({
          type: 'turn_completed',
          runId,
          turnNumber: turnCount,
          hasToolCalls: toolCalls.length > 0,
          timestamp: '',
          taxonomy: turnDecision.taxonomy,
        });

        const contentBlocks: Array<
          { type: 'thinking'; text: string } | { type: 'text'; text: string }
        > = [];
        if (thinkingText) contentBlocks.push({ type: 'thinking', text: thinkingText });
        contentBlocks.push({ type: 'text', text: displayText });

        console.log(
          `[AgentLoop] === LOOP EXIT: stop (reason=${turnDecision.reason}) ===` +
            `  turns=${turnCount} tokens={in:${tokenUsage.input} out:${tokenUsage.output} total:${tokenUsage.total}}`,
        );
        diag.exit('LOOP', `stop`, {
          reason: turnDecision.reason,
          turns: turnCount,
          tokensIn: tokenUsage.input,
          tokensOut: tokenUsage.output,
          tokensTotal: tokenUsage.total,
        });

        return {
          finalMessage: {
            role: 'assistant',
            content: contentBlocks,
            taskPlan: buildAccumulatedTaskPlan(accumulatedPlanBlock, accumulatedPlanTaskType),
            memoryReferences: input.memoryEntries,
          },
          turnCount,
          tokenUsage,
          decision: turnDecision,
        };
      }

      if (abortSignal.aborted) {
        const err2 = new Error('已中止') as Error & { name: string };
        err2.name = 'AbortError';
        throw err2;
      }

      // ===== Execute Tools =====
      // Collect pre-executed results (read-only tools that ran during streaming)
      // and execute remaining deferred (write) tools.
      const preExecResults = streamingExecutor ? await streamingExecutor.collectAllResults() : [];
      const preExecIds = new Set(preExecResults.map((r) => r.toolCallId));

      // Determine which tool calls still need execution
      const remainingCalls = toolCalls.filter((tc) => !preExecIds.has(tc.id));

      let toolResults: ToolResult[];
      if (remainingCalls.length > 0) {
        const deferredResult = await executeTools({
          toolCalls: remainingCalls,
          tools: effectiveTools,
          workingDir,
          runId,
          onToolStart,
          onToolEnd,
          onToolProgress,
          onRunEvent: (event) => onRunEvent(event),
          diag,
        });
        toolResults = [...preExecResults, ...deferredResult.results];
      } else {
        toolResults = preExecResults;
      }

      // Ensure results are in the same order as toolCalls
      const resultMap = new Map(toolResults.map((r) => [r.toolCallId, r]));
      toolResults = toolCalls
        .map((tc) => resultMap.get(tc.id))
        .filter((r): r is ToolResult => r !== undefined);

      // Add assistant + tool results to context
      const assistantBlocks: ContentBlock[] = [];
      if (thinkingText) assistantBlocks.push({ type: 'thinking', text: thinkingText });
      if (assistantText) assistantBlocks.push({ type: 'text', text: assistantText });
      if (assistantBlocks.length === 0) {
        assistantBlocks.push({ type: 'text', text: assistantText || '处理中...' });
      }
      const assistantMsg2: Message = {
        role: 'assistant',
        content: assistantBlocks,
        toolCalls,
      };
      contextMessages.push(assistantMsg2);

      const modelBodiesByCallId = new Map<string, string>();
      for (const tr of toolResults) {
        let content = formatToolResultForModel(tr);

        // Tool result lesson enhancement: if the tool failed, check
        // for a matching lesson and append a brief hint.
        if (!tr.success && tr.error) {
          const match = quickMatchLesson(workingDir, tr.name, tr.error, sessionId);
          if (match) {
            const full = match.entry;
            content += `\n\n📌 提示：之前出现过类似失败（${full.title}）。根因：${full.rootCause}。正确做法：${full.solution}`;
          }
        }

        modelBodiesByCallId.set(tr.toolCallId, content);
        contextMessages.push({
          role: 'tool',
          content,
          toolCallId: tr.toolCallId,
        });
      }

      // Turn Evidence: source-bearing bounded observations for this iteration.
      const turnId = `turn-${turnCount}`;
      const evidenceBatch = projectToolResultsToEvidence({
        sessionId,
        runId,
        turnId,
        toolResults,
        modelBodiesByCallId,
      });
      turnEvidence.append(evidenceBatch);
      if (evidenceBatch.length > 0) {
        onRunEvent({
          type: 'turn_evidence_recorded',
          runId,
          turnNumber: turnCount,
          turnId,
          count: evidenceBatch.length,
          evidenceIds: evidenceBatch.map((e) => e.evidenceId),
          timestamp: '',
        });
        diag.milestone('TURN_EVIDENCE', `${evidenceBatch.length} envelopes`, {
          turnId,
          tools: toolResults.map((t) => t.name).join(','),
          store: turnEvidencePath,
        });
      }

      if (completionGateActive) {
        // Prefer source-bearing TurnEvidence over raw tool snapshots.
        completionGateState = updateCompletionGateFromEvidence(
          completionGateState,
          evidenceBatch,
          turnCount,
        );
      }

      if (guardSimpleTask) {
        const materialChangeWasMade = progressGuardState.materialChangeMade;
        const guardUpdate = updateSimpleTaskProgressGuard(
          progressGuardState,
          toolCalls,
          toolResults,
        );
        progressGuardState = guardUpdate.state;
        if (!materialChangeWasMade && progressGuardState.materialChangeMade) {
          // If the forced-action reminder worked, leave room for targeted
          // verification plus a final answer instead of stopping immediately.
          loopTurnLimit = Math.max(loopTurnLimit, Math.min(configuredLoopTurnLimit, turnCount + 3));
        }
        if (guardUpdate.guidance) {
          const guidance: Message = { role: 'user', content: guardUpdate.guidance };
          contextMessages.push(guidance);
          onStream({ type: 'guidance_injected', text: guardUpdate.guidance });
          onRunEvent({
            type: 'guidance_injected',
            runId,
            text: guardUpdate.guidance,
            timestamp: '',
          });
          diag.milestone('PROGRESS_GUARD', 'guidance injected', {
            investigationTurns: progressGuardState.investigationTurns,
          });
        }
        if (guardUpdate.forceFinishWithinTurns !== undefined) {
          loopTurnLimit = Math.min(loopTurnLimit, turnCount + guardUpdate.forceFinishWithinTurns);
          diag.milestone('PROGRESS_GUARD', 'turn limit tightened', { loopTurnLimit });
        }
      }

      // Emit turn_end for intermediate (tool-use) turns
      const turnDurationMs = Date.now() - requestStartTime;
      console.log(
        `[AgentLoop] Turn ${turnCount} end: ${turnDurationMs}ms` +
          ` | tokens: +${tokenUsage.input + tokenUsage.output} (acc ${tokenUsage.total})` +
          ` | msgs: ${contextMessages.length}`,
      );
      diag.exit('TURN', `${turnCount}`, {
        durationMs: turnDurationMs,
        tokensTotal: tokenUsage.total,
        msgs: contextMessages.length,
      });
      onStream({ type: 'turn_end', turnCount, hasToolCalls: true });
      onRunEvent({
        type: 'turn_completed',
        runId,
        turnNumber: turnCount,
        hasToolCalls: true,
        timestamp: '',
      });

      let semanticProjectionApplied = false;
      if (settings.semanticCompactMode !== 'off' && headAnchor) {
        const modelContextWindow = extractContextWindow(model);
        const eligibility = selectSemanticCompactCandidate({
          messages: contextMessages,
          headAnchor,
          contextWindow: modelContextWindow,
          threshold: settings.semanticCompactThreshold,
          minNewTokens: settings.semanticCompactMinNewTokens,
          shadowCoveredThrough,
        });
        const candidate = eligibility.candidate;

        if (candidate) {
          const compactStartedAt = Date.now();
          let compactProviderResponseTelemetry: ProviderResponseTelemetry | undefined;
          onRunEvent({
            type: 'semantic_compact_started',
            runId,
            turnNumber: turnCount,
            mode: settings.semanticCompactMode,
            beforeTokens: candidate.beforeTokens,
            newlyCompletedTokens: candidate.newlyCompletedTokens,
            previousProjectionId: candidate.previousProjectionId,
            timestamp: '',
          });

          try {
            const compactRequest = buildSemanticCompactRequest(candidate);
            const compactProviderMessages = contextMessages
              .filter((message) => message.role !== 'system')
              .map(convertMessage);
            compactProviderMessages.push({ role: 'user', content: compactRequest });
            const compactContext = {
              systemPrompt,
              messages: compactProviderMessages,
              tools: toolDefs.map(convertToolDef),
            };
            const compactRequestMessages = contextMessages
              .filter((message) => message.role !== 'system')
              .slice(-2)
              .map((message) => {
                const content = getModelMessageTraceContent(message);
                return {
                  role: message.role,
                  length: content.length,
                  preview: content.slice(0, 200),
                  content: truncateTraceContent(content),
                };
              });
            compactRequestMessages.push({
              role: 'user',
              length: compactRequest.length,
              preview: compactRequest.slice(0, 200),
              content: truncateTraceContent(compactRequest),
            });

            onRunEvent({
              type: 'model_request_started',
              runId,
              turnNumber: turnCount,
              attempt: 1,
              provider: settings.activeProvider,
              model: settings.activeModel,
              requestKind: 'semantic_compact',
              timestamp: '',
            });
            diag.enter('LLM', 'semantic_compact', {
              turn: turnCount,
              msgs: compactContext.messages.length,
              tools: compactContext.tools.length,
            });

            const compactStream = streamSimpleFn(model, compactContext, {
              reasoning: settings.thinkingLevel,
              maxTokens: settings.semanticCompactMaxOutputTokens,
              signal: abortSignal,
              cacheRetention: 'long',
              sessionId,
              apiKey: getModelApiKey(model),
              headers: getProviderHeaders(model, sessionId),
              onResponse: (response: ProviderResponse) => {
                compactProviderResponseTelemetry = captureProviderResponse(
                  response,
                  compactStartedAt,
                );
                const telemetry = compactProviderResponseTelemetry;
                diag.milestone('LLM_HTTP', 'response_received', {
                  requestKind: 'semantic_compact',
                  ...telemetry,
                });
                onRunEvent({
                  type: 'model_response_received',
                  runId,
                  turnNumber: turnCount,
                  attempt: 1,
                  provider: settings.activeProvider,
                  model: settings.activeModel,
                  requestKind: 'semantic_compact',
                  responseHeadersLatencyMs: telemetry.headersLatencyMs,
                  providerStatus: telemetry.status,
                  providerRequestId: telemetry.requestId,
                  serverTiming: telemetry.serverTiming,
                  upstreamServiceTimeMs: telemetry.upstreamServiceTimeMs,
                  timestamp: '',
                });
              },
            });
            const compactResult = await handleStream({
              stream: compactStream,
              onStream,
              onRunEvent: (event) => onRunEvent(event),
              diag,
              settings,
              systemPrompt,
              runId,
              turnCount,
              requestAttempt: 1,
              requestStartTime: compactStartedAt,
              requestMsgSummaries: compactRequestMessages,
              getProviderResponseTelemetry: () => compactProviderResponseTelemetry,
              requestKind: 'semantic_compact',
              emitToStream: false,
            });
            tokenUsage.input += compactResult.tokenUsage.input;
            tokenUsage.output += compactResult.tokenUsage.output;
            tokenUsage.total += compactResult.tokenUsage.total;

            if (compactResult.toolCalls.length > 0) {
              onRunEvent({
                type: 'semantic_compact_rejected',
                runId,
                turnNumber: turnCount,
                reason: 'semantic_compact_tool_call',
                timestamp: '',
              });
            } else {
              const created = createSemanticProjection({
                outputText: compactResult.assistantText,
                headAnchor,
                candidate,
                maxProjectionTokens: settings.semanticCompactMaxOutputTokens,
              });
              if (!created.projection || !created.message) {
                onRunEvent({
                  type: 'semantic_compact_rejected',
                  runId,
                  turnNumber: turnCount,
                  reason: created.reason ?? 'invalid_projection_output',
                  timestamp: '',
                });
              } else {
                if (settings.semanticCompactMode === 'replace') {
                  const projectedMessages = applySemanticProjection({
                    messages: contextMessages,
                    headAnchor,
                    projectionMessage: created.message,
                  });
                  if (projectedMessages) {
                    contextMessages.length = 0;
                    contextMessages.push(...projectedMessages);
                    semanticProjectionApplied = true;
                    shadowCoveredThrough = undefined;
                  }
                } else {
                  shadowCoveredThrough = contextMessages.at(-1);
                }

                onRunEvent({
                  type: 'semantic_compact_completed',
                  runId,
                  turnNumber: turnCount,
                  mode: settings.semanticCompactMode,
                  projectionId: created.projection.id,
                  previousProjectionId: created.projection.previousProjectionId,
                  sourceDigest: created.projection.sourceDigest,
                  beforeTokens: candidate.beforeTokens,
                  projectionTokens: created.projection.estimatedTokens,
                  cacheReadTokens: compactResult.tokenUsage.cacheRead,
                  cacheWriteTokens: compactResult.tokenUsage.cacheWrite,
                  durationMs: Date.now() - compactStartedAt,
                  applied: semanticProjectionApplied,
                  sourceStartIndex: candidate.sourceStartIndex,
                  sourceEndIndex: candidate.sourceEndIndex,
                  projectionMessage:
                    settings.semanticCompactMode === 'replace' && created.message
                      ? created.message
                      : undefined,
                  timestamp: '',
                });
              }
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            console.warn(`[SemanticCompact] Rejected: ${reason}`);
            onRunEvent({
              type: 'semantic_compact_rejected',
              runId,
              turnNumber: turnCount,
              reason: `request_failed: ${reason}`,
              timestamp: '',
            });
          }
        }
      }

      // Allow hook to trim context or adjust state before the next turn
      if (prepareNextTurn && !semanticProjectionApplied) {
        const beforeMsgs = contextMessages.length;
        const modelContextWindow = extractContextWindow(model);
        const result2 = prepareNextTurn({
          assistantText,
          thinkingText,
          toolResults,
          contextMessages,
          turnCount,
          maxTurns: loopTurnLimit,
          modelContextWindow,
        });
        if (result2?.contextMessages) {
          contextMessages.length = 0;
          contextMessages.push(...result2.contextMessages);
          console.log(`[AgentLoop] Compaction: ${beforeMsgs}→${contextMessages.length} msgs`);

          // Active/stale prune may archive bodies — link artifact ids into evidence.
          const archiveLinks = collectArchiveLinksFromMessages(contextMessages);
          const linked = turnEvidence.linkArtifacts(archiveLinks);
          if (linked.length > 0) {
            diag.milestone('TURN_EVIDENCE', `linked ${linked.length} artifacts`, {
              toolCallIds: linked
                .map((e) => e.source.toolCallId)
                .filter(Boolean)
                .join(','),
            });
          }
        }
      } else {
        // Even without prepareNextTurn, link any existing placeholders in context.
        const archiveLinks = collectArchiveLinksFromMessages(contextMessages);
        if (archiveLinks.size > 0) {
          turnEvidence.linkArtifacts(archiveLinks);
        }
      }

      // Continue loop
    } catch (error) {
      if ((error as { name?: string }).name === 'AbortError') {
        console.log('[AgentLoop] Loop aborted');
        diag.exit('LOOP', 'aborted');
        throw new DOMException('Aborted', 'AbortError');
      }
      console.error('[AgentLoop] Unhandled error in loop:', error);
      diag.exit('LOOP', 'error', { error: (error as Error).message.slice(0, 200) });
      throw error;
    }
  }

  // Max turns reached
  console.log(
    `[AgentLoop] === LOOP EXIT: max turns (${loopTurnLimit}) ===` +
      `\n  turns=${turnCount} tokens={in:${tokenUsage.input} out:${tokenUsage.output} total:${tokenUsage.total}}` +
      `\n  finalMsgs=${contextMessages.length}`,
  );
  diag.exit('LOOP', 'max_turns', {
    maxTurns: loopTurnLimit,
    turns: turnCount,
    tokensTotal: tokenUsage.total,
    msgs: contextMessages.length,
  });

  return {
    finalMessage: {
      role: 'assistant',
      content: [
        {
          type: 'text' as const,
          text: `已达到当前任务的轮次限制（${loopTurnLimit}轮）。请查看已完成的进展；如需继续，可补充更具体的方向。`,
        },
      ],
      taskPlan: buildAccumulatedTaskPlan(accumulatedPlanBlock, accumulatedPlanTaskType),
      memoryReferences: input.memoryEntries,
    },
    turnCount,
    tokenUsage,
    decision: { decision: 'stop', reason: 'max_turns', taxonomy: 'max_turns_exhausted' },
  };
}

// ===== Helpers =====

function convertMessage(msg: Message): Record<string, unknown> {
  // Tool results must be sent with role "toolResult" (pi-ai converts this
  // to provider-specific formats: role "tool" for OpenAI/DeepSeek,
  // role "user" with tool_result content blocks for Anthropic).
  // The old approach converted to role "user" which lost the tool-result
  // semantics and confused the model.
  if (msg.role === 'tool') {
    const content =
      typeof msg.content === 'string'
        ? [{ type: 'text' as const, text: msg.content }]
        : msg.content
            .filter((b) => b.type === 'text' || b.type === 'thinking')
            .map((b) => {
              if (b.type === 'thinking')
                return { type: 'text' as const, text: (b as { text: string }).text };
              return { type: 'text' as const, text: b.text };
            });
    return {
      role: 'toolResult' as const,
      content,
      toolCallId: msg.toolCallId || '',
    };
  }

  if (msg.contextKind) {
    if (msg.contextKind === 'semantic_projection') {
      return {
        role: 'user' as const,
        content: getMessageTextContent(msg),
      };
    }
    return {
      role: 'user' as const,
      content: buildStructuredTaskPrompt(msg.contextKind, {
        text: getMessageTextContent(msg),
      }),
    };
  }

  if (!isStructuredTextRole(msg.role)) {
    return { role: msg.role, content: getMessageTextContent(msg) };
  }

  const structuredRole = msg.role;

  if (typeof msg.content === 'string') {
    return {
      role: structuredRole,
      content: buildStructuredTextMessage({ role: structuredRole, text: msg.content }),
    };
  }

  const textContent = getMessageTextContent(msg);
  const content = msg.content.map((block) => {
    if (block.type === 'text') {
      return {
        type: 'text',
        text: buildStructuredTextMessage({
          role: structuredRole,
          text: block.text,
        }),
      };
    }
    if (block.type === 'thinking') {
      return {
        type: 'thinking',
        thinking: buildStructuredTextMessage({ role: structuredRole, text: block.text }),
      } satisfies ThinkingContent;
    }
    if (block.type === 'tool_call')
      return {
        type: 'toolCall' as const,
        id: block.id,
        name: block.name,
        arguments: safeParseJson(block.arguments),
      };
    return block;
  });

  // Include tool_calls from msg.toolCalls (stored separately from content blocks).
  // pi-ai expects ToolCall blocks ({ type: "toolCall", id, name, arguments })
  // in the content array for ALL providers.
  const toolCalls =
    msg.toolCalls && msg.toolCalls.length > 0
      ? msg.toolCalls.map((tc) => ({
          type: 'toolCall' as const,
          id: tc.id,
          name: tc.name,
          arguments: safeParseJson(tc.arguments),
        }))
      : [];

  return {
    role: structuredRole,
    content:
      content.length > 0
        ? [...content, ...toolCalls]
        : [
            {
              type: 'text',
              text: buildStructuredTextMessage({
                role: structuredRole,
                text: textContent,
              }),
            },
            ...toolCalls,
          ],
    ...(msg.toolCallId ? { tool_call_id: msg.toolCallId } : {}),
  };
}

function convertToolDef(tool: ToolDefinition): Record<string, unknown> {
  // pi-ai expects { name, description, parameters } where parameters is
  // the full JSON Schema object (with type, properties, required).
  // The provider layer (e.g. Anthropic) reads parameters.properties and
  // parameters.required to build provider-specific formats like input_schema.
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}

function safeParseJson(str: string): unknown {
  try {
    return JSON.parse(str);
  } catch {
    return {};
  }
}

/**
 * Return the assistant text as-is. Thinking content belongs in the CallTracePanel,
 * not merged into the chat's visible answer.
 */
function mergeThinkingIntoAnswer(assistantText: string, _thinkingText: string): string {
  return assistantText || '已完成。';
}

function extractContextWindow(model: unknown): number {
  const m = model as Record<string, unknown> | null | undefined;
  if (!m) return 128_000;
  for (const key of ['contextWindow', 'context_window', 'maxInputTokens', 'max_input_tokens']) {
    const val = m[key];
    if (typeof val === 'number' && val > 0) return val;
  }
  return 128_000;
}

function getMessageTextContent(msg: Message): string {
  if (typeof msg.content === 'string') {
    return msg.content;
  }
  return msg.content
    .filter((b) => b.type === 'text' || b.type === 'thinking')
    .map((b) => ('text' in b ? b.text : ''))
    .join('\n');
}

function getModelMessageTraceContent(msg: Message): string {
  if (msg.role === 'tool') {
    return getMessageTextContent(msg);
  }

  if (msg.role === 'user' || msg.role === 'assistant') {
    return buildStructuredTextMessage({
      role: msg.role,
      text: getMessageTextContent(msg),
      toolCalls: msg.toolCalls,
    });
  }

  return getMessageTextContent(msg);
}

function isStructuredTextRole(role: Message['role']): role is 'user' | 'assistant' {
  return role === 'user' || role === 'assistant';
}

function truncateTraceContent(content: string): string {
  if (content.length <= TRACE_MESSAGE_CONTENT_LIMIT) return content;

  const marker = '\n\n[...trace content truncated; keeping head and latest tail...]\n\n';
  const headLength = Math.floor((TRACE_MESSAGE_CONTENT_LIMIT - marker.length) / 2);
  const tailLength = TRACE_MESSAGE_CONTENT_LIMIT - marker.length - headLength;
  return content.slice(0, headLength) + marker + content.slice(-tailLength);
}

/**
 * Try to extract tool calls from suncode.message JSON embedded in assistant text.
 * Returns null if no valid tool calls are found.
 */
function tryParseToolCallsFromText(
  text: string,
): { toolCalls: ToolCallContent[]; cleanedText: string } | null {
  // Look for suncode.message JSON — may appear at the start or within the text
  const jsonMatch = text.match(/\{\s*"type"\s*:\s*"suncode\.message"[\s\S]*?\}/);
  if (!jsonMatch) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonMatch[0]);
  } catch {
    return null;
  }

  const rawToolCalls = parsed.toolCalls as Array<Record<string, unknown>> | undefined;
  if (!rawToolCalls || !Array.isArray(rawToolCalls) || rawToolCalls.length === 0) {
    return null;
  }

  const toolCalls: ToolCallContent[] = [];
  for (const tc of rawToolCalls) {
    const id = (tc.id as string) || `fallback_${Date.now()}_${toolCalls.length}`;
    const name = tc.name as string;
    const args = tc.arguments;
    if (!name) continue;
    toolCalls.push({
      type: 'tool_call',
      id,
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
    });
  }

  if (toolCalls.length === 0) return null;

  // Remove the JSON block from the text to avoid polluting context
  const cleanedText = text.replace(jsonMatch[0], '').trim();

  return { toolCalls, cleanedText };
}

/**
 * Persist the task plan to .suncode/plans/task-current.md in real-time.
 * Called after every turn's stream completes if the assistant text contains
 * a 📋 执行计划：or 📋 进度更新：marker.
 */
function maybeSaveTurnPlan(assistantText: string, workingDir: string, sessionId: string): void {
  try {
    if (!assistantText?.includes('📋')) return;

    // Find the LAST plan marker
    const execIdx = assistantText.lastIndexOf('📋 执行计划：');
    const progIdx = assistantText.lastIndexOf('📋 进度更新：');
    const markerIdx = Math.max(execIdx, progIdx);
    if (markerIdx < 0) return;

    // Extract plan block
    const afterMarker = assistantText.slice(markerIdx);
    const blockEnd = afterMarker.indexOf('\n\n');
    const planBlock = blockEnd >= 0 ? afterMarker.slice(0, blockEnd) : afterMarker;

    const plansDir = getAgentDataSubdir(workingDir, '.suncode/plans', sessionId);
    if (!existsSync(plansDir)) {
      mkdirSync(plansDir, { recursive: true });
    }

    // Always overwrite the same "current" file so the right panel watches a single file
    writeFileSync(join(plansDir, 'task-current.md'), `# Task Plan\n\n${planBlock}\n`, 'utf-8');
  } catch {
    // Best-effort
  }
}

/**
 * Extract the latest 📋 plan block from a turn's assistant text.
 * Returns the block text and inferred task type, or null if no marker.
 */
function extractPlanBlock(
  assistantText: string,
): { text: string; taskType: TaskPlan['taskType'] } | null {
  if (!assistantText?.includes('📋')) return null;
  const execIdx = assistantText.lastIndexOf('📋 执行计划：');
  const progIdx = assistantText.lastIndexOf('📋 进度更新：');
  const markerIdx = Math.max(execIdx, progIdx);
  if (markerIdx < 0) return null;

  const afterMarker = assistantText.slice(markerIdx);
  const blockEnd = afterMarker.indexOf('\n\n');
  const block = blockEnd >= 0 ? afterMarker.slice(0, blockEnd) : afterMarker;
  return { text: block, taskType: 'execution' };
}

/**
 * Parse an accumulated 📋 plan block into a TaskPlan structure (non-streaming).
 * Mirrors the renderer's task-plan-parser so the final message can carry a
 * structured plan that survives multi-turn runs.
 */
function parsePlanBlockToTaskPlan(
  planBlock: string,
  taskType: TaskPlan['taskType'],
): TaskPlan | null {
  const steps: TaskStep[] = [];
  // End-of-line anchor must be `$`, not a literal `\$`.
  const strictRegex = /^\s*[-*+]\s+\[([ xX])\]\s+Step\s+(\d+):\s*(.+)$/gm;
  const looseRegex = /^\s*[-*+]\s+\[([ xX])\]\s*(.+)$/gm;

  let match: RegExpExecArray | null = strictRegex.exec(planBlock);
  while (match !== null) {
    const status: TaskStep['status'] =
      (match[1] ?? '').trim().toLowerCase() === 'x' ? 'done' : 'pending';
    const stepNum = parseInt(match[2] ?? '', 10);
    const raw = (match[3] ?? '').trim();
    const { description, result } = splitStepResult(raw);
    steps.push({ id: `step_${stepNum}`, index: stepNum, description, status, result });
    match = strictRegex.exec(planBlock);
  }

  if (steps.length === 0) {
    let autoIndex = 0;
    match = looseRegex.exec(planBlock);
    while (match !== null) {
      const status: TaskStep['status'] =
        (match[1] ?? '').trim().toLowerCase() === 'x' ? 'done' : 'pending';
      const raw = (match[2] ?? '').trim();
      autoIndex++;
      const numMatch = raw.match(/^(?:Step\s*)?(\d+)[.、:：]\s*/);
      let index: number;
      let descStart: number;
      if (numMatch) {
        index = parseInt(numMatch[1] ?? '', 10);
        descStart = numMatch[0]?.length ?? 0;
      } else {
        index = autoIndex;
        descStart = 0;
      }
      const { description, result } = splitStepResult(raw.slice(descStart));
      steps.push({ id: `step_${index}`, index, description, status, result });
      match = looseRegex.exec(planBlock);
    }
  }

  if (steps.length === 0) return null;
  return { taskType, steps };
}

function splitStepResult(raw: string): { description: string; result?: string } {
  const emdashIdx = raw.indexOf(' — ');
  if (emdashIdx > 0) {
    return {
      description: raw.slice(0, emdashIdx).trim(),
      result: raw.slice(emdashIdx + 3).trim(),
    };
  }
  const colonIdx = raw.indexOf('：');
  if (colonIdx > 4 && colonIdx < raw.length - 3) {
    return {
      description: raw.slice(0, colonIdx).trim(),
      result: raw.slice(colonIdx + 1).trim(),
    };
  }
  return { description: raw };
}

/** Build a TaskPlan from the accumulated plan block, if any. */
function buildAccumulatedTaskPlan(
  planBlock: string,
  taskType: TaskPlan['taskType'],
): TaskPlan | undefined {
  if (!planBlock) return undefined;
  return parsePlanBlockToTaskPlan(planBlock, taskType) ?? undefined;
}
