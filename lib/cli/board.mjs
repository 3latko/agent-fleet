import { loadConfig } from '../config.mjs';
import { startBoard } from '../../board/server.mjs';

export const summary = 'start the local board';

export async function main(args = []) {
  let port;
  const i = args.indexOf('--port');
  if (i !== -1) {
    port = Number(args[i + 1]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      process.stderr.write('fleet board: --port needs a number from 0 to 65535\n');
      return 1;
    }
  }
  let board;
  let want = port;
  try {
    want ??= loadConfig().port;
    board = await startBoard({ port: want });
  } catch (e) {
    process.stderr.write(
      e.code === 'EADDRINUSE'
        ? `fleet board: port ${want} is already in use\n`
        : `fleet board: ${e.message}\n`,
    );
    return 1;
  }
  process.stdout.write(`board: ${board.url}  (set FLEET_URL to this in ~/.claude/settings.json env)\n`);
  await new Promise((done) => {
    const stop = () => done();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await board.close();
  return 0;
}
