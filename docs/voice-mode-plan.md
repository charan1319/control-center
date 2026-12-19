# Voice mode implementation plan

## Scope

Add shared browser dictation to existing Claude Code and Codex sessions.
Capture audio on the device viewing Control Center. Use browser
speech recognition; no new paid audio service, saved audio,
or changes to agent launch, approval, or model configuration.

The user explicitly excluded read-aloud on 2026-09-29. Spoken output is outside
this implementation.

## User flow

1. Tap the microphone to append speech to the current editable draft.
2. Tap Stop, review/edit the draft, and press Send.
3. Check the selected session and live agent composer before delivering a
   dictated draft. Reject uncertain destinations and preserve the draft.

## Contracts

- Recognition has no send callback or spoken send commands. Speech ending in
  “send it” is ordinary draft content. Final results append without duplicating
  previous results or replacing typed text. Typing ends dictation and preserves
  the edited draft; interim results are a separate preview.
- Show permission/requesting, listening, and error states. Fail visibly on
  microphone/network/start errors. No automatic recognition restart/retry loop.
  Abort on session/tab change, unmount, or page hiding; discard late
  callbacks from abandoned recognition instances. Bound a recording session.
- A draft containing dictated content remains marked as voice after editing or
  stopping. It must use REST (including in the terminal tab), with `source:
  'voice'` and the expected tmux target. Clear provenance only after successful
  send or clearing the draft. Disable scheduling of dictated drafts, since a
  later scheduled send would not retain these checks.
- The server fails closed for unsupported CLIs, waiting permission/dialogs,
  stopped/paused sessions, changed targets, unknown or shell foreground
  processes, busy or nonempty composers, failed inspection, and control input.
  Dictated messages must be a single line without tabs or ASCII control bytes;
  line breaks could become shell commands if the foreground CLI exits.
  Inspect an exact live pane and expected agent process, reject overlapping
  voice deliveries, and revalidate before submitting after any delay. Never
  deliver voice through the raw terminal socket or approve permissions.
- Ordinary typed terminal input and existing scheduled messages retain their
  established interfaces. Voice guards are scoped to voice submissions.
- Require the server's `voiceInputGuard` capability before a dictated send so
  an updated browser cannot submit through an old server lacking these checks.
- Browser capability, HTTPS requirements, and recognition privacy are explained
  in the UI/docs.

## File ownership

- Dictation delegate: InputBar, useVoiceInput, InputBar CSS, api.sendInput options,
  SessionDetail send callback/props, and bounded browser recognition helpers.
- Delivery delegate: server voice input handling, inspection/decision helpers,
  focused delivery tests. Do not change approval or scientific gates.
- Primary: this plan, integration review/fixes, isolated browser validation,
  final documentation, build/typecheck and regression assessment.

## Acceptance and rollout

Validate that speech never sends automatically, typed drafts survive, failures
preserve drafts, abandoned recognition callbacks cannot target another session,
terminal voice sends use REST, and denied/unknown/busy/shell destinations receive
no input. Validate no automatic send/retry across reconnects. Use synthetic transcripts
and an isolated database; do not send test prompts to real agent sessions.

Run focused tests, the existing Node suite, TypeScript checking, and the client
build. Use headless browser tests with fake recognition if the local
browser harness is available. Actual phone microphone/voice quality remains a
device check; never claim a mock validates real audio hardware.

Review live serving and restart/cgroup arrangements before activating backend
changes. Do not change network exposure, configure Tailscale, or restart running
agents as part of this feature. HTTPS and private Tailscale access are already
supported deployment options. Document activation and browser limitations.

## Limits

Browser recognition support varies and may use a vendor service; do not claim
all speech stays on device. Live tmux process/composer checks reduce accidental
delivery risk but cannot make an external terminal state check atomic against a
CLI exit. Unknown state is a rejected send, with the draft retained for review.
Process lifetime checks currently require Linux `/proc`, available in this WSL
deployment. Unrecognized CLI composer layouts are rejected.

## Validation record

- Full Node regression suite: 406 tests passed with four concurrent test files.
  The first sandboxed run could not open localhost sockets or spawn child
  processes; the rerun with the required host access passed.
- Isolated Chromium validation: 19 scenarios passed using synthetic API,
  WebSocket, and speech-recognition fixtures, including stale callbacks,
  draft retention, explicit sending, and guarded terminal delivery.
- TypeScript checking and the production client build passed. A missing
  declaration for the existing OpenCode display module was added so the
  project typecheck can complete; it changes no runtime behavior.
- Read-only live checks verified foreground Claude/Codex process identities
  and identified Claude's nonbreaking-space prompt separator. Occupied Claude
  composers and busy/dialog states remain blocked. No test input was sent to
  real agents. Actual microphone permission and transcription quality still
  require a check on the user's device.

## Activation record

Activated on 2026-09-29. Published the validated client assets before replacing
the served index, then restarted only `control-center.service`. Before restart,
the tmux server and Claude/Codex processes were verified in a separate systemd
scope. The service is running, `/api/info` advertises `voiceInputGuard: true`,
and the served page references the validated production bundle. All five
existing tmux panes retained their IDs, shell PIDs, and foreground commands.
No agent session was restarted and network exposure was unchanged.
