#!/usr/bin/env node
import { SpritesClient } from "@fly/sprites";

/**
 * rsync's remote shell (`rsync -e "node sprite-rsh.js"`): runs the requested command on the Sprite named by
 * SPRITE_NAME and pipes stdin, stdout, and stderr through the Sprites exec connection, so no SSH access is needed.
 */
class SpriteRemoteShell {
  static async run(argv: readonly string[], environment: NodeJS.ProcessEnv): Promise<number> {
    const [, , , ...command] = argv; // rsync passes the host first; the Sprite comes from the environment.
    const name = environment.SPRITE_NAME;
    const token = environment.SPRITES_API_TOKEN?.trim();
    if (!name || !token || command.length === 0) {
      process.stderr.write("sprite-rsh needs SPRITE_NAME, SPRITES_API_TOKEN, and a command.\n");
      return 2;
    }
    // Like ssh, run the command through a shell: rsync already escapes its arguments for one, and `--rsync-path` may
    // chain commands.
    const remote = new SpritesClient(token).sprite(name).spawn("/bin/bash", ["-c", command.join(" ")]);
    // Writing stdin before the exec connection opens fails, and rsync sends its handshake immediately.
    remote.once("spawn", () => process.stdin.pipe(remote.stdin));
    // rsync closes its end when it finishes or fails; its own exit status reports the outcome.
    process.stdout.on("error", () => undefined);
    remote.stdout.pipe(process.stdout);
    remote.stderr.pipe(process.stderr);
    remote.on("error", (error: unknown) => {
      process.stderr.write(`sprite-rsh: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(255);
    });
    return await remote.wait();
  }
}

const code = await SpriteRemoteShell.run(process.argv, process.env);
process.stdout.write("", () => process.exit(code));
