# Agent Rules

Before finishing work, always run type and Biome checks.
- Run `bunx tsc --noEmit`
- Run `bun run check:write`
- Run `bun run check`

## Format and structure

- Let Biome handle formatting and import order. Use `import type` for type-only imports, `@/` across subsystems, and relative imports within a subsystem.
- Keep the main path easy to follow. Prefer early returns for guard cases over nested `if/else`. Validate untrusted input at the boundary with Zod; don’t repeat checks already guaranteed by validation or types.
- Split large classes and files by responsibility, not by line count. Keep related code together and follow neighboring modules’ naming and layout.
- Break large functions into focused helpers. Keep the top-level function as a coordinator that makes the order of operations and early exits clear. Avoid helpers or wrappers that only add indirection.
- Extract complex conditions into named predicates. Give intermediate checks meaningful names so each part of the decision is easy to understand.
- Keep provider classes thin: wire the catalog and transport, and leave model discovery to the catalog, protocol mapping to the transport, and streamed message assembly to the builder. Keep shared contracts in `types.ts` and wire types with their provider.
- Keep managers focused on coordination: `ProviderManager` owns registration and selection; `ToolManager` validates arguments, dispatches calls, and normalizes results. Leave implementation details to providers and tools.
- Split logical blocks of code, large variable declarations, or unrelated if statements by new line.

## Bun

Default to using Bun instead of Node.js.

- Use `bun <file>` instead of `node <file>` or `ts-node <file>`
- Use `bun test` instead of `jest` or `vitest`
- Use `bun install` instead of `npm install`
- Use `bun run <script>` instead of `npm run <script>`
- Use `bunx <package> <command>` instead of `npx <package> <command>`
- Bun automatically loads .env, so don't use dotenv.

### APIs

- `bun:sqlite` for SQLite. Don't use `better-sqlite3`.
- `WebSocket` is built-in. Don't use `ws`.
- Prefer `Bun.file` over `node:fs`'s readFile/writeFile
- Bun.$`ls` instead of execa.

### Testing

Use `bun test` to run tests.

```ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

## Result Type

Use `Result<T, E>` from `src/core/Result.ts` for expected/recoverable failures.
`Result` can be used as a type and as an object. **DO NOT** import both

```ts
import { Result } from "@/core/Result";

function getProviderModels(providerId: string): Result<string[]> {
  if (providerId.length === 0) {
    return Result.fromCanonical("Provider id is required", "Pass a non-empty id");
  }

  return Result.Ok(["model-a", "model-b"]);
}
```

Prefer narrowing with `Result.isOk`/`Result.isErr`:

```ts
const result = getProviderModels(input);

if (Result.isOk(result)) {
  console.log(result.value);
} else {
  console.error(result.error.message);
}
```

Working with promises:
```ts
const result = await Result.fromPromise(fetch());
if (Result.isErr(result)) {
  return Result.fromCanonical("Fetch error");
}
```
