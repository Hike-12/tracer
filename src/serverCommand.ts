import path from "node:path";

interface ServerCommand {
  executable?: string;
  args: string[];
}

export function serverCommand(input: string): ServerCommand | undefined {
  const tokens = /(?:[^\s"'|&<>;]|"[^"]*"|'[^']*')+/g;
  const parts = input.trim().match(tokens) ?? [];
  if (!parts.length || input.replace(tokens, "").trim()) return;
  const words = parts.map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single));
  const interpreter = path.basename(words[0]);
  let executable: string | undefined;
  const options: string[] = [];
  if (/^py(?:\.exe)?$/i.test(interpreter)) {
    executable = words.shift();
    if (/^-3(?:\.\d+)?$/.test(words[0] ?? "")) options.push(words.shift()!);
  } else if (/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(interpreter)) {
    const command = words.shift()!;
    if (/[\\/]/.test(command) || /^python3\.\d+/i.test(interpreter)) executable = command;
  }
  while (words[0] && /^-(?:B|u|OO?|s|[XW].*)$/.test(words[0])) {
    const flag = words.shift()!;
    options.push(flag);
    if ((flag === "-X" || flag === "-W") && words[0]) options.push(words.shift()!);
  }
  const entry = words[0];
  if (!entry) return;
  if (entry === "-m" && /^[a-z_]\w*(?:\.[a-z_]\w*)*$/i.test(words[1] ?? "")) {
    return { executable, args: [...options, ...words] };
  }
  if (entry === "uvicorn" || entry === "flask" || (entry === "django" && words[1] === "runserver")) {
    return { executable, args: [...options, "-m", ...words] };
  }
  if (!entry.startsWith("-") && entry.toLowerCase().endsWith(".py")) {
    return { executable, args: [...options, ...words] };
  }
  return undefined;
}
