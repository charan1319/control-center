export interface AttachmentReference {
  path: string;
  name: string;
  size: number;
}

export interface VoiceDraftBinding {
  sessionId: string;
  tmuxTarget: string;
}

export interface PersistentDraft {
  text: string;
  attachments: AttachmentReference[];
  voiceBinding: VoiceDraftBinding | null;
  changeId: string | null;
  updatedAt: number;
}

export interface PanelSelection {
  left: string | null;
  right: string | null;
}

export const UI_STATE_STORAGE_KEY: string;
export const UI_STATE_VERSION: number;
export const MAX_DRAFT_TEXT_LENGTH: number;
export const MAX_DRAFT_ATTACHMENTS: number;

export function loadSessionDraft(sessionId: string, storage?: Storage): PersistentDraft;
export function subscribeSessionDraft(sessionId: string, listener: () => void): () => void;
export function updateSessionDraft(
  sessionId: string,
  updater: (current: PersistentDraft) => Pick<PersistentDraft, 'text' | 'attachments' | 'voiceBinding'>,
  storage?: Storage,
): PersistentDraft;
export function clearSessionDraftIfUnchanged(sessionId: string, changeId: string | null, storage?: Storage): boolean;
export function clearSessionDraft(sessionId: string, storage?: Storage): void;
export function loadPanelSelection(storage?: Storage): PanelSelection;
export function savePanelSelection(selection: PanelSelection, storage?: Storage): PanelSelection;
export function resolvePanelSelection(
  stored: PanelSelection,
  sessionIds: string[],
  priorityLeft?: string,
): PanelSelection;
export function resetPersistenceMemoryForTests(): void;
