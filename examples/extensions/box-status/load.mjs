// The action of the sample: one line of output that covey writes to the thread as a note.
import os from "node:os";

const [one, five, fifteen] = os.loadavg().map((n) => n.toFixed(2));
console.log(`load on ${os.hostname()}: ${one} ${five} ${fifteen}`);
