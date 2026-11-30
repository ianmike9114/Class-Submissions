# Offline submit (drafts + auto-send)

Deliberate design decisions and known limits. Read before editing the offline
dashboard, the outbox or the "Saved offline" badge.

Many learners have no internet at home. A student who has opened their
dashboard once can open it again offline, submit photos, a link or code, and
the work sends by itself when the phone is back online.

## What works offline and what does not

- **Works:** opening `student.html` (service worker shell + cached Firebase SDK),
  seeing saved classes and assignments, submitting photos / link / code.
- **Online only:** quizzes (the timer is anchored to server time), the code
  **Run** button (Wandbox), joining a class, first sign-in on a new phone.
- The student must have loaded the dashboard online at least once on that
  phone. With no saved copy, the page shows the usual connection error.

## Read path (opening offline)

- `sw.js` caches `https://www.gstatic.com/firebasejs/10.12.2/*` cache-first
  (`SDK_PREFIX`). The URL is versioned, so cache-first is safe; a new SDK
  version is a new URL. Bumping the SDK version means updating `SDK_PREFIX`.
- `js/student.js` `loadEverything()` writes a small snapshot
  (`lms.offlineSnap.<uid>` in localStorage, `OFFLINE_PREFIX` in
  `js/assignment-cache.js`): last good enrollments list + hidden section ids.
- **Offline mode** (`offlineMode`) turns on when `navigator.onLine` is false,
  the enrollments read fails with a network error, or it returns empty from
  cache, and a snapshot exists. Then the page renders from the snapshot and the
  assignment/submission caches **whatever their age**, runs no network reads,
  starts no listeners, and **writes no cache** (an offline empty answer must
  never overwrite good saved data). A slim "You're offline" bar replaces the
  red connection error.
- A connection lost part-way through a load also falls back to offline mode;
  the caches are only rebuilt after every read succeeds, so they are intact.
  A `getDocs` answered from Firestore's memory cache (`metadata.fromCache`)
  counts as offline too (`serverOnly` in `loadEverything()`), so an empty
  cached answer never replaces the saved lists.
- After a reconnect Firestore can answer from cache for a few seconds, so
  `refreshAfterReconnect()` reloads again at 10 s, 20 s ... 60 s while the
  page is still in offline mode (or the student is typing).
  `studentIsBusy()` counts a box only if its text differs from what the page
  put there (`defaultValue`), so a code box pre-filled with starter code no
  longer blocks every refresh.

## Write path (the outbox)

- `js/outbox.js`: IndexedDB `lms-offline` / store `outbox`, not localStorage
  (15 photos x 48k chars would fill localStorage's ~5 MB fast).
- **Every Submit goes through the outbox, online or not.** `wireSubmitForm()`
  validates and checks `isPastDue()` at press time, saves the item, then tries
  to send it at once (`sendQueued`); if that can't finish, `flushOutbox()`
  sends it later. The outbox item is the source of truth until Firestore
  confirms the write; it is deleted only after that.
- Item id = submission doc id `${assignmentId}_${uid}`, so a resend always lands
  on the same doc and can never make a duplicate. The queued card has no form,
  so a student changes queued work by removing the saved copy and submitting
  again; that new copy replaces the old one.
- Items carry `uid`; `flushOutbox()` sends only the signed-in student's items
  (shared phones: student A's work is never sent under student B).
- Sends use the existing paths (`createSubmission()`, the edit `updateDoc`),
  so the graded/returned protections still apply. Each send is raced with a
  20 s timeout (`withSendTimeout`): Firestore's `setDoc` only resolves on a
  server answer and would otherwise hang forever offline. A timed-out write is
  not cancelled (the SDK sends it when the connection returns), so a retry of
  the same copy waits on that write (`inflightWrites`) instead of queueing
  another full copy, and an item is deleted only if its `capturedAt` still
  matches (a newer copy saved meanwhile stays queued). "Remove saved copy"
  warns that a copy that already started sending may still arrive.
- `classifySendError()`: network/timeout/`unavailable`/`unauthenticated`
  (token lagging a reconnect) = retry with backoff
  (15 s doubling to 5 min, `backoffMs`); `permission-denied`, graded-meanwhile
  (`stateChanged`) and other server "no" = **failed**, shown as "Needs
  attention" with "Try again" / "Remove saved copy". Failed items are never retried silently.
- Triggers: page start (`startOutbox()`), the `online` event, the tab becoming
  visible, the backoff timer, and the card's "Send now" button. `flushOutbox()`
  returns at once while `navigator.onLine === false` so it does not burn a
  20 s timeout and block the `online` trigger.
- `isPastDue()` is not re-checked at send time: the decision was made when the
  student pressed Submit. `submittedAt` is the press time (phone clock).
- After a successful send, `afterOwnSubmissionWrite()` runs as for any student
  write (read-budget rule).

## Teacher badge and rules

- Only a send that **waited** (not the immediate one) adds
  `savedOffline: true` and `syncedAt: serverTimestamp()`.
- `firestore.rules` allows those two keys on student create and update, with
  `savedOffline == true` / `is bool` and `syncedAt == request.time` (the
  student cannot backdate the send time). **Deploy the rules before the JS**:
  with old rules every queued send is refused and lands in "Needs attention".
- `js/teacher.js` shows "Saved offline · sent <date>" (`offlineBadgeHtml`,
  rule in `showOfflineBadge()`): only while that copy is the latest one. A
  later online edit has a newer `submittedAt`, so the old badge hides itself.
  The teacher decides lateness; nothing is auto-excused, and `submittedAt` is
  the phone's clock, so it is shown as information, not proof.

## Known limits

- **iPhone Safari deletes site storage after 7 days without a visit** unless the
  page is added to the Home Screen. `requestPersistentStorage()` asks for
  persistent storage, and the student page shows an "Add to Home Screen" tip
  on iPhone (not installed) while work is queued.
- No background sync: the work sends only while the LMS page is open. Service
  worker Background Sync is Chromium-only and not used.
- Teacher pages have no offline mode.
