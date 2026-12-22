'use strict';
// Fix for clip uploads in atem-connection 3.11.x while another program (such as ATEM Software Control) is using
// the media pool. The switcher then answers "busy, retry" and the frame has to be sent again from the beginning.
// The library asks again, but does not resend the frame description and carries on from the old position in the data,
// so the switcher waits forever for the rest. Here a retried frame really starts over.
const { DataTransferUploadClipFrame } = require('atem-connection/dist/dataTransfer/dataTransferUploadClip');
const { DataTransferState } = require('atem-connection/dist/dataTransfer/dataTransfer');
const DT = require('atem-connection/dist/commands/DataTransfer');
const { RLE_HEADER } = require('atem-connection/dist/lib/converters/rle');

const RETRY_WAIT = 100; // ms, so a busy switcher is not flooded
const state = new WeakMap(); // frame -> {sent, restarted}
const of = (f) => { let s = state.get(f); if (!s) state.set(f, s = { sent: 0, restarted: false }); return s; };

const proto = DataTransferUploadClipFrame.prototype;
const handle = proto.handleCommand;

proto.handleCommand = async function (command, oldState) {
  const s = of(this);
  if (command instanceof DT.DataTransferErrorCommand && command.properties.errorCode === DT.ErrorCode.Retry) {
    s.sent = 0;
    s.restarted = true;
    await new Promise((ok) => setTimeout(ok, RETRY_WAIT));
    return this.startTransfer(command.properties.transferId);
  }
  if (command instanceof DT.DataTransferUploadContinueCommand && s.restarted) {
    s.restarted = false;
    oldState = DataTransferState.Ready; // makes the library send the description again
  }
  return handle.call(this, command, oldState);
};

// Same as the library's version, but with a position that can go back to 0
proto.getNextChunks = function ({ transferId, chunkSize, chunkCount }) {
  const s = of(this), data = this.data, size = Math.floor(chunkSize / 8) * 8, out = [];
  for (let i = 0; i < chunkCount && s.sent < data.length; i++) {
    let end = s.sent + size;
    if (end >= data.length) end = data.length;
    // never split an RLE block (header, value, count) between two packets
    else if (data.readBigUInt64BE(end - 8) === RLE_HEADER) end -= 8;
    else if (data.readBigUInt64BE(end - 16) === RLE_HEADER) end -= 16;
    out.push(new DT.DataTransferDataCommand({ transferId, body: data.subarray(s.sent, end) }));
    s.sent = end;
  }
  return out;
};
