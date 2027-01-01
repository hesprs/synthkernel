<h1 align="center">
    <img src="assets/logo.svg" alt="SynthKernel logo" width="280px">
    <br />
    SynthKernel
    <br />
</h1>

<h4 align="center">A type safe and highly modular architecture for modular monolith development.</h4>

<p align="center">
    <img src="https://img.shields.io/badge/%F0%9F%96%90%EF%B8%8F%20Made%20by-Humans-333333?labelColor=25C260" alt="Made by Humans">
    <img src="https://img.shields.io/badge/%F0%9F%A6%BE%20Agent%20Skill-Available-333333?labelColor=8A2BF2" alt="Agent Skill Available">
    <a href="https://github.com/hesprs/synthkernel/actions">
        <img src="https://img.shields.io/github/actions/workflow/status/hesprs/synthkernel/ci.yml?style=flat&logo=github&logoColor=white&label=CI&labelColor=d4ab00&color=333333" alt="ci">
    </a>
</p>

<p align="center">
    <a href="https://github.com/hesprs/synthkernel/tree/main/whitepaper.ipynb">
        <strong>Whitepaper</strong>
    </a> •
    <a href="https://github.com/hesprs/synthkernel/tree/main/skill">
        <strong>Agent Skill</strong>
    </a> •
    <a href="#-copyright--licenses">
        <strong>Licenses</strong>
    </a>
</p>

## What is SynthKernel?

SynthKernel is a low-level TypeScript architecture for building structured [modular monoliths](https://www.geeksforgeeks.org/system-design/what-is-a-modular-monolith/?spm=a2ty_o01.29997173.0.0.4f2555fbU2saKo) . It combines OOP, advanced generics, and the Facade Pattern to push Inversion of Control through structural typing.

SynthKernel composes plain classes into a shared, type-safe context. The class that creates a context becomes a facade, exposing the composed APIs. Modules define APIs, execute logic, contribute to the context through their constructor and `root`, and read what they need from siblings. This results in an application structure clearly representable as a tree diagram. The philosophy is universally applicable across software, OS design, and robotics.

## Core Capability

SynthKernel eliminates the architectural friction of "God Objects" and manual registries by enforcing a type-safe, modular composition model. It leverages TypeScript's type system to automatically orchestrate capabilities, ensuring that adding a feature instantly augments both runtime behavior and static types. This guarantees strict modularity, zero configuration drift, and inherent testability without sacrificing scalability.

## Miscellaneous

### Reactive primitives

The reactive primitives, `ref`, `hook`, and `computed`, come from the package entry point.

`ref` holds a mutable value. Call it with no arguments to read, or with a new value to write and notify subscribers, which receive `(newValue, oldValue)` on every change that passes the `equals` check. `subscribe` accepts `{ immediate: true }` and returns an unsubscribe function; `clear` drops every subscriber.

`hook` is an event emitter. Calling it dispatches its arguments to every subscriber, and returning `STOP_PROPAGATION` stops the remaining subscribers.

`computed` derives a value from refs, tracking whatever the getter reads and re-tracking on every evaluation. Pass `{ deps: [...] }` for explicit tracking, and `dispose` to unsubscribe from dependencies.

```ts
import { computed, ref } from 'synthkernel';

const show = ref(true);
const a = ref(1);
const b = ref(10);
const value = computed(() => (show() ? a() : b()));
```

### Type inspector

The `synthkernel` command, the type inspector, resolves one type alias from one TypeScript project and prints a standalone type-alias declaration. The alias must be accessible in the input file's top-level type scope, declared there or imported into it, and the nearest `tsconfig.json` walking up from the file's directory is the project config.

The inspector unfolds aliases that instantiate other aliases, folds direct aliases in place, preserves ambient containers such as `Map` and `ReadonlyArray` (emitted as `readonly T[]`) while resolving aliases inside their arguments, unfolds recursive aliases once, and merges pure object literals that meet in an intersection. Expansion runs at most `--max-depth` passes, `25` by default; reaching the limit prints the current type and exits successfully.

Failures (invalid arguments, no installed compiler, invalid project diagnostics, inaccessible or non-alias names) go to stderr with exit status `1`. The full specification lives in [`src/type-inspector.md`](src/type-inspector.md).

```ts
// input
type Wrapper<T> = { value: T };
type Result = Wrapper<{ id: number }>;

// output
type Result = { value: { id: number } };
```

## Whitepaper

The whitepaper is available as both a [Jupyter Notebook](https://github.com/hesprs/synthkernel/blob/main/whitepaper.ipynb) and a plain [Markdown file](https://github.com/hesprs/synthkernel/blob/main/whitepaper.md).

To read the notebook interactively, you need Jupyter Lab with a TypeScript kernel. After cloning the repository:

```sh
bun install
bun jupyter-bun install # register TS kernel
```

Then open `whitepaper.ipynb` in your viewer (Jupyter WebUI or VSCode), choose the TS kernel.

## Agent Skill

SynthKernel is AI-native, a skill is written to make agents more comfortable when navigating inside a SynthKernel repo.

**To install the skill**:

Choose `npx` / `pnpm dlx` / `bunx` or whatever according your preference, take `npx` as an example:

```sh
npx skills add hesprs/synthkernel
```

The command will scaffold and find 1 skill. Then select the coding agent, whether to install globally and installation method according to your needs. Continue the scaffolder and the skill will be installed.

## 📝 Copyright & Licenses

Copyright ©️ 2026-2027 Hesprs (Hēsperus)

Architecture whitepaper and README licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)<br>Agent skill and `synthkernel` npm package licensed under the [MIT License](https://mit-license.org/)
