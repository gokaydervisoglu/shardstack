// Console output. Plain text, no colours when the output is not a terminal or NO_COLOR is set.
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : String(text));

export const green = paint(32);
export const red = paint(31);
export const yellow = paint(33);
export const dim = paint(2);
export const bold = paint(1);

export const MARK = { pass: green('✓'), warn: yellow('!'), fail: red('✗'), info: dim('·') };

export const say = (...parts) => console.log(...parts);
export const shardLine = (index, text) => console.log(`${dim(`[shard ${index}]`)} ${text}`);

export const seconds = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`);
