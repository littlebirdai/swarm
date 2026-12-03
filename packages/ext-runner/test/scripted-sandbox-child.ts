let starts = 0;
let buffered = "";

const write = (text: string) => process.stdout.write(text);

const DONE = '{"t":"entered"}\n{"t":"done","value":"1"}\n';

const scripts: Record<string, () => void> = {
  ok: () => write(DONE),
  "malformed-done": () =>
    write('{"t":"entered"}\n{"t":"done","value":"{not-json"}\n'),
  "non-string-done": () => write('{"t":"entered"}\n{"t":"done","value":7}\n'),
  "trailing-bytes": () => write(`${DONE}{"t":"lo`),
  "extra-line": () => write(`${DONE}{"t":"log","text":"late"}\n`),
  "crash-on-reuse": () => {
    if (starts > 1) process.exit(1);
    write(DONE);
  },
  crash: () => process.exit(1),
};

async function serve() {
  for await (const chunk of Bun.stdin.stream()) {
    buffered += new TextDecoder().decode(chunk);
    let index = buffered.indexOf("\n");
    while (index >= 0) {
      const line = buffered.slice(0, index);
      buffered = buffered.slice(index + 1);
      index = buffered.indexOf("\n");
      const message = JSON.parse(line) as { t: string; source?: string };
      if (message.t !== "start") continue;
      starts += 1;
      scripts[message.source ?? ""]?.();
    }
  }
}

serve().catch(() => process.exit(5));
