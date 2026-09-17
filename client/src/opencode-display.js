// OpenCode may persist several assistant messages for one user turn when a
// provider returns finish:"unknown". Some are real continuations; others are
// restarted drafts. Keep every chunk accessible, but move superseded-looking
// drafts into one disclosure and join the final continuation chain into the
// assistant response shown by default.

function isExplicitContinuation(value) {
  if (typeof value !== 'string') return false;
  const text = value.trimStart();
  if (!text) return false;
  const head = text.slice(0, 160);
  return /^(?:#{1,6}\s*)?.*\bcontinued\b/i.test(head)
    || /^(?:[-*\u2022]\s+)/.test(text)
    || /^\d+[.)]\s*(?:\([^)]*continued[^)]*\)|continued\b)/i.test(text)
    || /^\.{3}/.test(text);
}

function interruptedDetail(chunks) {
  const intro = 'OpenCode marked these chunks with an unknown finish state before continuing. They may be partial continuations or restarted drafts; the original text is preserved here.';
  const bodies = chunks.map((entry, index) => `### Chunk ${index + 1}\n\n${entry.content}`);
  return [intro, ...bodies].join('\n\n---\n\n');
}

/**
 * @param {Array<Record<string, any>>} entries
 * @returns {Array<Record<string, any>>}
 */
export function prepareOpenCodeEntries(entries) {
  const lastFresh = new Map();
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (
      entry.type === 'assistant'
      && entry.group_id?.startsWith('opencode:')
      && (entry.stop_reason === 'unknown' || entry.stop_reason === 'end_turn')
      && !isExplicitContinuation(entry.content)
    ) {
      lastFresh.set(entry.group_id, index);
    }
  }

  const hiddenByGroup = new Map();
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const boundary = entry.group_id ? lastFresh.get(entry.group_id) : undefined;
    if (entry.type === 'assistant' && entry.stop_reason === 'unknown' && boundary != null && index < boundary) {
      const hidden = hiddenByGroup.get(entry.group_id) || [];
      hidden.push({ index, entry });
      hiddenByGroup.set(entry.group_id, hidden);
    }
  }

  const noticeAt = new Map();
  const hiddenIndexes = new Set();
  for (const hidden of hiddenByGroup.values()) {
    if (hidden.length === 0) continue;
    for (const item of hidden) hiddenIndexes.add(item.index);
    const first = hidden[0];
    noticeAt.set(first.index, {
      type: 'system',
      subtype: 'meta',
      content: `${hidden.length} interrupted OpenCode response chunk${hidden.length === 1 ? '' : 's'} hidden`,
      detail: interruptedDetail(hidden.map(item => item.entry)),
      timestamp: first.entry.timestamp,
    });
  }

  const visible = [];
  for (let index = 0; index < entries.length; index++) {
    const notice = noticeAt.get(index);
    if (notice) visible.push(notice);
    if (!hiddenIndexes.has(index)) visible.push(entries[index]);
  }

  const merged = [];
  for (const entry of visible) {
    const previous = merged.at(-1);
    if (
      entry.type === 'assistant'
      && entry.group_id?.startsWith('opencode:')
      && previous?.type === 'assistant'
      && previous.group_id === entry.group_id
    ) {
      previous.content = `${String(previous.content || '').trimEnd()}\n\n${String(entry.content || '').trimStart()}`;
      previous.stop_reason = entry.stop_reason || previous.stop_reason;
      continue;
    }
    merged.push({ ...entry });
  }
  return merged;
}
