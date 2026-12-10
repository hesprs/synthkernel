// oxlint-disable import/no-nodejs-modules

import { expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const executeFile = promisify(execFile);
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const inspectorPath = join(projectRoot, 'src/type-inspector.ts');

type InspectorResult = { code: number; stderr: string; stdout: string };

async function execute(
	inspector: string,
	cwd: string,
	arguments_: Array<string>,
): Promise<InspectorResult> {
	try {
		const { stderr, stdout } = await executeFile(process.execPath, [inspector, ...arguments_], {
			cwd,
			encoding: 'utf8',
		});
		return { code: 0, stderr, stdout };
	} catch (error) {
		const failure = error as { code?: number; stderr?: string; stdout?: string };
		return {
			code: typeof failure.code === 'number' ? failure.code : 1,
			stderr: failure.stderr ?? '',
			stdout: failure.stdout ?? '',
		};
	}
}

async function inspect(
	filePath: string,
	aliasName: string,
	arguments_: Array<string> = [],
): Promise<InspectorResult> {
	return execute(inspectorPath, projectRoot, [filePath, aliasName, ...arguments_]);
}

async function withIsolatedInspector(
	compiler: 'none' | 'typescript',
	callback: (inspector: string, directory: string) => Promise<void>,
): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), 'synthkernel-compiler-'));
	const inspector = join(directory, 'type-inspector.ts');
	const link = join(directory, 'node_modules/typescript');

	try {
		await copyFile(inspectorPath, inspector);
		if (compiler === 'typescript') {
			await mkdir(dirname(link), { recursive: true });
			await symlink(join(projectRoot, 'node_modules/tsrs'), link, 'dir');
		}
		await callback(inspector, directory);
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
}

async function withProject(
	source: string,
	callback: (filePath: string) => Promise<void>,
	compilerOptions: Record<string, unknown> = {},
	files: Record<string, string> = {},
): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), 'synthkernel-inspector-'));
	const filePath = join(directory, 'fixture.ts');

	try {
		await writeFile(
			join(directory, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					lib: ['ESNext', 'DOM'],
					module: 'ESNext',
					moduleResolution: 'bundler',
					strict: true,
					target: 'ESNext',
					...compilerOptions,
				},
				include: ['**/*.ts'],
			}),
		);
		await writeFile(filePath, `export {};\n${source}`);

		for (const [path, content] of Object.entries(files)) {
			const file = join(directory, path);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, content);
		}

		await callback(filePath);
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
}

test('resolves generic aliases while preserving configured lib containers', async () => {
	await withProject(
		[
			'type Transformer<T> = (input: T) => T;',
			'type CacheTransformer = Transformer<Map<string, Uint8Array<ArrayBuffer>>>;',
		].join('\n'),
		async (filePath) => {
			const result = await inspect(filePath, 'CacheTransformer');

			expect(result).toStrictEqual({
				code: 0,
				stderr: '',
				stdout: 'type CacheTransformer = (input: Map<string, Uint8Array<ArrayBuffer>>) => Map<string, Uint8Array<ArrayBuffer>>;\n',
			});
		},
	);
});

test('unfolds nested direct aliases after expanding a synthetic alias', async () => {
	await withProject(
		[
			'type Direct = { id: number };',
			'type Wrapper<T> = { value: T };',
			'type Result = Wrapper<Direct>;',
		].join('\n'),
		async (filePath) => {
			const result = await inspect(filePath, 'Result');

			expect(result.stdout).toBe(
				'type Result = {\n    value: {\n        id: number;\n    };\n};\n',
			);
		},
	);
});

test('unfolds a written import type referencing a generic alias', async () => {
	await withProject(
		"type Result = import('./lib').Box<string>;",
		async (filePath) => {
			const result = await inspect(filePath, 'Result');

			expect(result.stdout).toBe('type Result = {\n    value: string;\n};\n');
		},
		{},
		{ 'lib.ts': 'export type Box<T> = { value: T };\n' },
	);
});

test('unfolds a written import type referencing a direct alias', async () => {
	await withProject(
		"type Result = import('./lib').Direct;",
		async (filePath) => {
			const result = await inspect(filePath, 'Result');

			expect(result.stdout).toBe('type Result = {\n    id: number;\n};\n');
		},
		{},
		{ 'lib.ts': 'export type Direct = { id: number };\n' },
	);
});

test('unfolds import types generated for an imported target', async () => {
	await withProject(
		"import type { Result } from './lib';",
		async (filePath) => {
			const result = await inspect(filePath, 'Result');

			expect(result.stdout).toBe(
				'type Result = {\n    box: {\n        value: string;\n    };\n};\n',
			);
		},
		{},
		{
			'lib.ts':
				'export type Box<T> = { value: T };\nexport type Result = { box: Box<string> };\n',
		},
	);
});

test('unfolds helper aliases inside a generic target', async () => {
	await withProject(
		['type Wrapper<T> = { value: T };', 'type Generic<T> = Readonly<Wrapper<T>>;'].join('\n'),
		async (filePath) => {
			const result = await inspect(filePath, 'Generic');

			expect(result.stdout).toBe('type Generic<T> = {\n    readonly value: T;\n};\n');
		},
	);
});

test('preserves types declared by compilerOptions.types', async () => {
	await withProject(
		['type Wrapper<T> = { value: T };', 'type Result = Container<Wrapper<number>>;'].join('\n'),
		async (filePath) => {
			const result = await inspect(filePath, 'Result');

			expect(result.stdout).toBe('type Result = Container<{\n    value: number;\n}>;\n');
		},
		{ types: ['ambient'] },
		{
			'node_modules/@types/ambient/index.d.ts':
				'declare interface Container<T> { item: T; }\n',
		},
	);
});

test('preserves self-referential types', async () => {
	await withProject('type Recursive = string | Recursive[];', async (filePath) => {
		const result = await inspect(filePath, 'Recursive', ['--max-depth', '2']);

		expect(result.stdout).toBe('type Recursive = string | Recursive[];\n');
	});
});

test('unfolds a recursive alias once and preserves generated self references', async () => {
	await withProject(
		[
			'type Recursive<T> = { value: T; next?: Recursive<T> };',
			'type Result = Recursive<string>;',
		].join('\n'),
		async (filePath) => {
			const result = await inspect(filePath, 'Result');

			expect(result.stdout).toBe(
				'type Result = {\n    value: string;\n    next?: Recursive<string> | undefined;\n};\n',
			);
		},
	);
});

test('unfolds recursive context construction', async () => {
	const filePath = join(projectRoot, 'skill/example/index.ts');
	const result = await inspect(filePath, 'Context');

	expect(result.stdout).toContain('type Context = {');
});

test('resolves indexed access aliases without expanding the source context', async () => {
	const filePath = join(projectRoot, 'skill/example/index.ts');
	const result = await inspect(filePath, 'AllOptions');

	expect(result).toStrictEqual({
		code: 0,
		stderr: '',
		stdout:
			'type AllOptions = {\n' +
			'    appName: string;\n' +
			'    debug?: boolean;\n' +
			"    logLevel: 'DEBUG' | 'ERROR' | 'INFO' | 'WARN';\n" +
			'    maxLogs?: number;\n' +
			'    minMessageLength: number;\n' +
			'    maxMessageLength: number;\n' +
			'};\n',
	});
});

test('stops before nested expansion at max depth zero', async () => {
	await withProject(
		['type Wrapper<T> = { value: T };', 'type Result<T> = Readonly<Wrapper<T>>;'].join('\n'),
		async (filePath) => {
			const result = await inspect(filePath, 'Result', ['--max-depth=0']);

			expect(result.stdout).toBe('type Result<T> = Readonly<Wrapper<T>>;\n');
		},
	);
});

test('resolves imported aliases accessible at file scope', async () => {
	await withProject(
		"import type { Shared } from './shared';",
		async (filePath) => {
			const result = await inspect(filePath, 'Shared');

			expect(result.stdout).toBe('type Shared<T> = {\n    value: T;\n};\n');
		},
		{},
		{ 'shared.ts': 'export type Shared<T> = { value: T };\n' },
	);
});

test('reports inaccessible aliases with a non-zero exit status', async () => {
	await withProject('type Present = string;', async (filePath) => {
		const result = await inspect(filePath, 'Missing');

		expect(result).toStrictEqual({
			code: 1,
			stderr: `Type alias "Missing" is not accessible at the top level of ${filePath}.\n`,
			stdout: '',
		});
	});
});

test('combines pure object participants around preserved references', async () => {
	await withProject(
		'type Mixed = { a: string } & { b: number } & Map<string, string> & { d: boolean };',
		async (filePath) => {
			const result = await inspect(filePath, 'Mixed');

			expect(result.stdout).toBe(
				'type Mixed = {\n    a: string;\n    b: number;\n    d: boolean;\n} & Map<string, string>;\n',
			);
		},
	);
});

test('intersects member types when a name appears in several participants', async () => {
	await withProject('type Dup = { a: string } & { a: number };', async (filePath) => {
		const result = await inspect(filePath, 'Dup');

		expect(result.stdout).toBe('type Dup = {\n    a: string & number;\n};\n');
	});
});

test('combines method signatures into intersected function types', async () => {
	await withProject(
		'type Methods = { f(): void } & { f(x: string): number };',
		async (filePath) => {
			const result = await inspect(filePath, 'Methods');

			expect(result.stdout).toBe(
				'type Methods = {\n    f: (() => void) & ((x: string) => number);\n};\n',
			);
		},
	);
});

test('leaves intersections with at most one pure object participant unchanged', async () => {
	await withProject('type Single = { a: string } & Map<string, string>;', async (filePath) => {
		const result = await inspect(filePath, 'Single');

		expect(result.stdout).toBe('type Single = {\n    a: string;\n} & Map<string, string>;\n');
	});
});

test('does not combine literals declaring index, call, or construct signatures', async () => {
	await withProject(
		[
			'type WithIndex = { a: string } & { [key: string]: number };',
			'type WithCall = { a: string } & { (): void };',
			'type WithConstruct = { a: string } & { new (): void };',
		].join('\n'),
		async (filePath) => {
			expect((await inspect(filePath, 'WithIndex')).stdout).toBe(
				'type WithIndex = {\n    a: string;\n} & {\n    [key: string]: number;\n};\n',
			);
			expect((await inspect(filePath, 'WithCall')).stdout).toBe(
				'type WithCall = {\n    a: string;\n} & {\n    (): void;\n};\n',
			);
			expect((await inspect(filePath, 'WithConstruct')).stdout).toBe(
				'type WithConstruct = {\n    a: string;\n} & {\n    new (): void;\n};\n',
			);
		},
	);
});

test('does not combine array or tuple participants', async () => {
	await withProject(
		['type Arr = string[] & { a: string };', 'type Tup = [string] & { a: string };'].join('\n'),
		async (filePath) => {
			expect((await inspect(filePath, 'Arr')).stdout).toBe(
				'type Arr = string[] & {\n    a: string;\n};\n',
			);
			expect((await inspect(filePath, 'Tup')).stdout).toBe(
				'type Tup = [\n    string\n] & {\n    a: string;\n};\n',
			);
		},
	);
});

test('combines intersections nested inside the type expression', async () => {
	await withProject(
		'type Nested = { outer: { a: string } & { b: number } } & { c: boolean };',
		async (filePath) => {
			const result = await inspect(filePath, 'Nested');

			expect(result.stdout).toBe(
				'type Nested = {\n    outer: {\n        a: string;\n        b: number;\n    };\n    c: boolean;\n};\n',
			);
		},
	);
});

test('does not combine intersections at max depth zero', async () => {
	await withProject(
		'type Plain = { a: string } & { b: number } & Map<string, string>;',
		async (filePath) => {
			const result = await inspect(filePath, 'Plain', ['--max-depth=0']);

			expect(result.stdout).toBe(
				'type Plain = {\n    a: string;\n} & {\n    b: number;\n} & Map<string, string>;\n',
			);
		},
	);
});

test('uses the typescript package when tsrs is unavailable', async () => {
	await withIsolatedInspector('typescript', async (inspector, directory) => {
		await writeFile(
			join(directory, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					lib: ['ESNext'],
					module: 'ESNext',
					moduleResolution: 'bundler',
					strict: true,
					target: 'ESNext',
				},
				include: ['fixture.ts'],
			}),
		);
		const filePath = join(directory, 'fixture.ts');
		await writeFile(filePath, 'export {};\ntype Result = { a: string } & { b: number };\n');

		const result = await execute(inspector, directory, [filePath, 'Result']);

		expect(result).toStrictEqual({
			code: 0,
			stderr: '',
			stdout: 'type Result = {\n    a: string;\n    b: number;\n};\n',
		});
	});
});

test('fails when no TypeScript 7.1 compiler is installed', async () => {
	await withIsolatedInspector('none', async (inspector, directory) => {
		const filePath = join(directory, 'fixture.ts');
		await writeFile(filePath, 'export {};\ntype Result = string;\n');

		const result = await execute(inspector, directory, [filePath, 'Result']);

		expect(result).toStrictEqual({
			code: 1,
			stderr: 'No TypeScript 7.1 compiler found. Install "tsrs" or "typescript".\n',
			stdout: '',
		});
	});
});
