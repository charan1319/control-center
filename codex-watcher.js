import { watch, statSync, openSync, readSync, closeSync } from 'node:fs';

const activeWatchers = new Map();

// Watches a Codex rollout for tool calls, to drive heartbeats and file-edit
// tracking. Approval prompts are NOT detected here: current Codex records no
// approval request in its rollout (verified against a real 16MB 0.15x rollout:
// 201 function_calls, none with an escalation marker), so the pane poller in
// server.js is the only mechanism.
export function startWatching(sessionId, transcriptPath, onHeartbeat) {
  if (!transcriptPath || activeWatchers.has(sessionId)) return;
  let lastSize = 0;
  try { lastSize = statSync(transcriptPath).size; } catch { return; }

  const checkNewContent = () => {
    try {
      const currentSize = statSync(transcriptPath).size;
      if (currentSize <= lastSize) return;
      const fd = openSync(transcriptPath, 'r');
      const buf = Buffer.alloc(currentSize - lastSize);
      readSync(fd, buf, 0, buf.length, lastSize);
      closeSync(fd);
      lastSize = currentSize;
      for (const line of buf.toString('utf8').split('\n').filter(Boolean)) {
        try {
          const entry = JSON.parse(line);

          // Codex format: response_item with function_call or custom_tool_call
          if (entry.type === 'response_item') {
            const payload = entry.payload;
            if (payload?.type === 'function_call') {
              let filePath = null;
              let args = {};
              try {
                args = JSON.parse(payload.arguments || '{}');
                filePath = args.file_path || args.path || null;
              } catch { /* ignore */ }

              onHeartbeat({ tool_name: payload.name, file_path: filePath });
            } else if (payload?.type === 'custom_tool_call') {
              let filePath = null;
              if (payload.name === 'apply_patch' && payload.input) {
                const match = payload.input.match(/\*\*\* (?:Add|Update|Delete) File: (.+)/);
                if (match) filePath = match[1];
              }
              onHeartbeat({ tool_name: payload.name, file_path: filePath });
            }
          }

          // Claude format: assistant message with tool_use blocks
          if (entry.type === 'assistant' && entry.message?.content) {
            for (const block of entry.message.content) {
              if (block.type === 'tool_use') {
                onHeartbeat({ tool_name: block.name, file_path: block.input?.file_path || null });
              }
            }
          }
        } catch { /* skip malformed lines */ }
      }
    } catch { /* file may not exist yet */ }
  };

  let watcher = null;
  try {
    watcher = watch(transcriptPath, { persistent: false }, checkNewContent);
  } catch { /* watch may fail on some filesystems */ }
  const interval = setInterval(checkNewContent, 3000);
  activeWatchers.set(sessionId, { watcher, interval, lastSize });
}

export function stopWatching(sessionId) {
  const entry = activeWatchers.get(sessionId);
  if (!entry) return;
  entry.watcher?.close();
  clearInterval(entry.interval);
  activeWatchers.delete(sessionId);
}

export function isWatching(sessionId) {
  return activeWatchers.has(sessionId);
}

export function stopAll() {
  for (const sessionId of [...activeWatchers.keys()]) stopWatching(sessionId);
}
