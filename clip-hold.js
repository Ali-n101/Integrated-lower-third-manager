'use strict';
// Keeps the switcher's lock on Clip 1 for as long as this app is connected.
// atem-connection gives the lock back after every upload. ATEM Software Control then takes it to read the whole clip
// back, which holds up the next upload for minutes. Playing the clip does not need the lock.
const { DataTransferLockingQueue } = require('atem-connection/dist/dataTransfer/dataTransferQueue');
const { DataTransfer, DataTransferState } = require('atem-connection/dist/dataTransfer/dataTransfer');

const kept = new WeakSet(); // the queues whose lock is not given back
const proto = DataTransferLockingQueue.prototype;
const giveBack = proto.transferCompleted;
const clear = proto.clearQueueAndAbort;

proto.transferCompleted = function () { if (!kept.has(this)) giveBack.call(this); };
proto.clearQueueAndAbort = function (reason) { kept.delete(this); clear.call(this, reason); }; // connection ends or restarts

// A transfer that sends nothing: it finishes as soon as the switcher grants the lock
class TakeLock extends DataTransfer {
  async startTransfer() { this.resolvePromise(); return { newState: DataTransferState.Finished, commands: [] }; }
  async handleCommand() { return { newState: DataTransferState.Finished, commands: [] }; }
}

const queueOf = (atem) => atem.dataTransferManager.getClipLock(0);

/** Resolves once Clip 1 is ours. Waits its turn if another program is using it. Call again after every reconnect. */
function holdClip(atem) {
  const q = queueOf(atem);
  if (kept.has(q)) return Promise.resolve();
  kept.add(q);
  return q.enqueue(new TakeLock());
}

/** Gives Clip 1 back, unless it is being uploaded to right now (then it goes back at the end). */
function releaseClip(atem) {
  const q = queueOf(atem);
  if (!kept.delete(q)) return;
  if (!q.activeTransfer) giveBack.call(q);
}

module.exports = { holdClip, releaseClip };
