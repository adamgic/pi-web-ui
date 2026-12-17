/** Browser-safe projections of Pi's ordinary session entries and live events. */
export function textContent(content) {
  if (typeof content === 'string') return content;
  return (content || []).map(block => block.type === 'text' ? block.text : block.type === 'image' ? '[Image]' : '').join('');
}

export function usageOf(view) {
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, context: view.context?.tokens };
  for (const message of [...view.entries.filter(entry => entry.type === 'message').map(entry => entry.message), ...view.completed]) {
    if (message.role !== 'assistant' || !message.usage) continue;
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) total[key] += message.usage[key] || 0;
    total.cost += message.usage.cost?.total || 0;
  }
  return total;
}

export function transcriptOf(view) {
  const items = [];
  const calls = new Map();
  let task;
  function finishTask(active = false) {
    if (!task || active || !task.lastReply || task.lastReply.streaming) return;
    const { message, item, endedAt } = task.lastReply;
    if (!['stop', 'length', 'error', 'aborted'].includes(message.stopReason) || endedAt === undefined) return;
    item.finishedAt = new Date(endedAt).toISOString();
    if (task.startedAt !== undefined) item.durationMs = Math.max(0, endedAt - task.startedAt);
  }
  function add(message, key, streaming = false, timestamp) {
    if (message.role === 'system' || (message.role === 'custom' && message.display === false)) return;
    if (message.role === 'toolResult') {
      let tool = calls.get(message.toolCallId);
      if (!tool) { tool = { key, type: 'tool', name: message.toolName }; items.push(tool); calls.set(message.toolCallId, tool); }
      Object.assign(tool, { status: message.isError ? 'error' : 'done', output: textContent(message.content) });
      return;
    }
    if (message.role !== 'assistant') {
      const item = { key, type: message.role === 'user' ? 'user' : 'notice', text: textContent(message.content) };
      if (message.role === 'user') {
        finishTask();
        // The entry timestamp is when Pi consumed the prompt, excluding time in its queue.
        const startedAt = timestampMs(timestamp) ?? timestampMs(message.timestamp);
        task = { startedAt };
        if (startedAt !== undefined) item.startedAt = new Date(startedAt).toISOString();
      }
      items.push(item);
      return;
    }
    const item = { key, type: 'assistant', text: textContent(message.content),
      thinking: message.content.filter(block => block.type === 'thinking').map(block => block.thinking).join('\n'),
      streaming, stopped: message.stopReason === 'aborted',
      error: message.stopReason === 'aborted' ? '' : message.errorMessage || (message.stopReason === 'error' ? 'error' : '') };
    items.push(item);
    if (task) {
      const responseStart = timestampMs(message.timestamp);
      // Assistant timestamps mark request START, not completion. Never use them alone as finish times.
      const endedAt = responseStart !== undefined && Number.isFinite(message.durationMs) && message.durationMs >= 0
        ? timestampMs(responseStart + message.durationMs) : timestampMs(timestamp);
      task.lastReply = { message, item, streaming, endedAt };
    }
    for (const block of message.content) {
      if (block.type !== 'toolCall') continue;
      const tool = { key: `${key}:${block.id}`, type: 'tool', name: block.name, args: block.arguments,
        status: streaming ? 'preparing' : message.stopReason === 'toolUse' ? 'pending' : 'not run' };
      calls.set(block.id, tool); items.push(tool);
    }
  }
  for (const entry of view.entries) {
    if (entry.type === 'message') add(entry.message, entry.id, false, entry.timestamp);
    else if (entry.type === 'custom_message' && entry.display) add({ role: 'custom', content: entry.content }, entry.id);
    else if (entry.type === 'compaction' || entry.type === 'branch_summary') items.push({ key: entry.id, type: 'compaction', text: entry.summary });
  }
  view.completed.forEach((message, index) => add(message, `pending:${index}`));
  if (view.streaming) add(view.streaming, 'streaming', true);
  finishTask(view.busy || view.timing?.running);
  for (const slot of view.tools) {
    let tool = calls.get(slot.callId);
    if (!tool) { tool = { key: `live:${slot.callId}`, type: 'tool', name: slot.name }; items.push(tool); }
    if (['done', 'error'].includes(tool.status)) continue;
    Object.assign(tool, { status: slot.status, args: slot.args ?? tool.args, output: slot.output ?? tool.output });
  }
  return items;
}

function timestampMs(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const milliseconds = new Date(value).getTime();
  return Number.isFinite(milliseconds) ? milliseconds : undefined;
}

export function formatDuration(milliseconds) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60);
  return hours ? `${hours}h ${minutes}m ${seconds % 60}s` : minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

/** Local display time with consistent day.month.year separators; storage stays UTC. */
export function formatDateTime(value, timeZone) {
  const milliseconds = timestampMs(value);
  if (milliseconds === undefined) return 'Unknown';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone, day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(milliseconds).map(part => [part.type, part.value]));
  return `${parts.day}.${parts.month}.${parts.year}, ${parts.hour}:${parts.minute}:${parts.second}`;
}
