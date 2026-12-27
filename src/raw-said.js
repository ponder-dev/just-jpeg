// Runs inside LibRaw's own worker, before LibRaw loads. What it finds wrong
// with a file it only prints on the error console, so each line goes to the
// decode instead (raw.js). LibRaw's own class passes over a message with no id.
console.error = (...line) => { globalThis.postMessage({ said: line.join(' ') }); };
