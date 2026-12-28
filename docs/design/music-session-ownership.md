# C2 · Music ownership and recovery

Proposed for storage review at dff2332. ADR 0026 remains authoritative.
Neither Undo storage nor a new wire format is enabled.

## One inverse per member

Keep version 44 and the existing session row. Propose one additive SQLite
table keyed by user ID with cascading member deletion, last observed session
revision, structural generation, ordered current occurrence IDs and a nullable
inverse. Install transactionally on fresh and existing 44 databases under
writer admission. Verify the exact shape before use. Missing history means
no Undo. On incompatible storage leave it untouched and serve ordinary
sessions. Never infer history from a client checkpoint.

Generate a unique opaque occurrence ID on insertion, including each manual
duplicate. Carry it through moves. Align IDs with canonical logical refs after
manual precedence and generated deduplication. The inverse contains only the
prior ordered occurrence IDs and validated track or owned request refs,
allowlisted contextual reasons and prior Skip/Wait policy. Bound each side by
the current 5,000 logical entry limit. Replace the single record atomically,
without chaining. No manifests, titles, URLs, output descriptors, tickets,
historical position or resolved request payloads.

* Claim the same base revision under the session writer lock for every write.
  An ordered occurrence, logical ref, provenance or boundary policy change
  advances generation and replaces the inverse. The second edit permanently
  invalidates the first. A failed claim changes neither.
* Seek, cursor advance, repeat, shuffle mode alone and output handoff advance
  revision only. Update the revision guard without rewriting either JSON list.
  Request resolution alone changes the playable projection. Visibility loss
  invalidates history. An older binary's unobserved write breaks the revision
  guard and discards history on next access.
* Keep legacy flat replacements authoritative, including provenance downgrade.
  Identical canonical order preserves ordinal mapping. Ambiguous replacement
  invalidates history and reseeds identities. Never guess a moved duplicate.
* Undo requires both current revision and generation. Revalidate both sides
  under current member access and rebuild from registered data. Discard unsafe
  history. Map the live occurrence and, for a resolved request, the selected
  child ID. Preserve the latest finite position including rewinds. If missing,
  ambiguous or beyond a Wait boundary, require explicit resolution without
  mutation. Never cross Wait for playback or prefetch. Consume the inverse,
  advance both counters and restore paused on reload. Never recreate cast
  authority. Resolve active remote playback before changing its mapping.

## Current output recovery

Until persistent occurrence IDs exist, invalidate Sonos on changes to the
ordered playable IDs, stored logical refs or boundary policy. A live ticket
must match the member and speaker. Require one strictly increasing, in-range
index per granted track in ticket order. Gaps are valid for filtered queues.
Check again at speaker acknowledgement. A stale prune must win the revision
claim before expiring a ticket. Web and Apple can check mapping shape locally,
but only the server can compare it to the grant.

## Device inventory and teardown

Scope copies by server, member and device. The local manifest records track
identity, version, delivered format, verified sizes, local references and save
state. Keep private display data local. Never sync copies or credentials.
Publish after bounded streaming, verification and atomic completion. Enforce
128 MiB audio and 2 MiB artwork. Discard interrupted staging. Reconcile locally
on launch, play verified compatible copies disconnected, distinguish missing
files from unknown history after manifest loss. A last-owner hint grants no
access. The static web shell must contain no private data.

On logout, account/server change or authorization loss, invalidate the owner
generation before canceling requests, transfers, playback and pending writes.
Reject late callbacks, revoke live capabilities, release object URLs, clear
resident queues, lyrics, artwork and controls, and isolate retained saves.
Explicit removal deletes only that owner's copies. Reauthenticate before
reconnecting. A diverged revision always requires a choice.

## Hold points

Before adoption require C0 evidence, storage review, refreshed schema snapshot,
existing-install and interrupted-install tests, restart and backup recovery
with history, and prior-binary open/write/reopen proof. Exercise duplicate move,
rewind, second edit, stale Undo, visibility loss and Wait across both clients.
Retain the 10,000-entry QUEUE stress case for local feedback and durability.
A 10,000-entry PUT must return 422 and preserve the prior revision and queue.
Measure LAN acknowledgements up to 5,000 entries and report the unsupported
10,000-entry LAN gate separately as blocked pending review. Never split the
edit into multiple revisions or count rejection as an acknowledgement.
Hold L4 exposure until these checks and QUEUE, MEM, OFF and NET pass.
Rollback ignores the additive table and retains existing revision semantics.
