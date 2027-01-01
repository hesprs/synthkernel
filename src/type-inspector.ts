#!/usr/bin/env node
// oxlint-disable import/no-nodejs-modules
// oxlint-disable max-lines
import { access, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type {
	IntersectionTypeNode,
	MethodSignatureDeclaration,
	Node,
	NodeArray,
	PropertySignatureDeclaration,
	SourceFile,
	TypeAliasDeclaration,
	TypeLiteralNode,
	TypeNode,
	TypeNodeBase,
	TypeParameterDeclaration,
} from 'tsrs/ast';
import type {
	API,
	Checker,
	CompilerOptions,
	Diagnostic,
	NodeBuilderFlags,
	Program,
	Symbol,
} from 'tsrs/async';

type ApiModule = typeof import('tsrs/async');
type AstModule = typeof import('tsrs/ast');

type Compiler = { api: ApiModule; ast: AstModule; fs: typeof import('tsrs/fs') };

type Session = { api: API; compiler: Compiler; flags: NodeBuilderFlags };

type ProjectView = Session & { checker: Checker; program: Program; sourceFile: SourceFile };

type ProjectConfig = { fileNames: Array<string>; options: CompilerOptions };

type CliOptions = { aliasName: string; filePath: string; maxDepth: number };

type ObjectMember = PropertySignatureDeclaration | MethodSignatureDeclaration;

type PureObjectLiteral = TypeLiteralNode & { readonly members: NodeArray<ObjectMember> };

type ExpansionPlan = {
	changed: boolean;
	readonlyArrays: Map<Node, TypeNode>;
	replacements: Map<Node, TypeNode>;
	unfoldedRecursiveAliases: Set<string>;
};

type ExpansionResult = { changed: boolean; type: TypeNode; unfoldedRecursiveAliases: Set<string> };

const DEFAULT_MAX_DEPTH = 25;
const OUTPUT_ALIAS_BASE = '__SynthKernelResolvedType';

const HELPER_TYPES = new Set([
	'Awaited',
	'Capitalize',
	'ConstructorParameters',
	'Exclude',
	'Extract',
	'InstanceType',
	'Lowercase',
	'NoInfer',
	'NonNullable',
	'Omit',
	'OmitThisParameter',
	'Parameters',
	'Partial',
	'Pick',
	'Readonly',
	'ReadonlyArray',
	'Record',
	'Required',
	'ReturnType',
	'ThisParameterType',
	'ThisType',
	'Uncapitalize',
	'Uppercase',
]);

async function loadCompiler(): Promise<Compiler> {
	for (const name of ['tsrs', 'typescript'])
		try {
			return {
				api: (await import(`${name}/async`)) as ApiModule,
				ast: (await import(`${name}/ast`)) as AstModule,
				fs: (await import(`${name}/fs`)) as Compiler['fs'],
			};
		} catch {
			// The package is not installed; try the next candidate.
		}

	throw new Error('No TypeScript 7.1 compiler found. Install "tsrs" or "typescript".');
}

function usage(): string {
	return 'Usage: synthkernel <file-path> <type-alias> [--max-depth <non-negative integer>]';
}

function parseArguments(arguments_: Array<string>): CliOptions {
	const positional: Array<string> = [];
	let maxDepth = DEFAULT_MAX_DEPTH;

	for (let index = 0; index < arguments_.length; index += 1) {
		const argument = arguments_[index];

		if (argument === '--max-depth') {
			const value = arguments_[index + 1];
			if (value === undefined) throw new Error(`Missing value for --max-depth.\n${usage()}`);
			maxDepth = parseMaxDepth(value);
			index += 1;
			continue;
		}

		if (argument.startsWith('--max-depth=')) {
			maxDepth = parseMaxDepth(argument.slice('--max-depth='.length));
			continue;
		}

		if (argument.startsWith('-')) throw new Error(`Unknown option: ${argument}\n${usage()}`);
		positional.push(argument);
	}

	if (positional.length !== 2) throw new Error(usage());

	return { aliasName: positional[1], filePath: resolve(positional[0]), maxDepth };
}

function parseMaxDepth(value: string): number {
	if (!/^\d+$/u.test(value)) throw new Error('--max-depth must be a non-negative integer.');
	const depth = Number(value);
	if (!Number.isSafeInteger(depth))
		throw new Error('--max-depth must be a non-negative safe integer.');
	return depth;
}

async function findConfigFile(directory: string): Promise<string | undefined> {
	let current = resolve(directory);
	for (;;) {
		const candidate = join(current, 'tsconfig.json');
		try {
			await access(candidate);
			return candidate;
		} catch {
			// No tsconfig.json here; keep walking up.
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

async function loadProjectConfig(session: Session, filePath: string): Promise<ProjectConfig> {
	const configPath = await findConfigFile(dirname(filePath));
	if (configPath === undefined) throw new Error(`No tsconfig.json found for ${filePath}.`);

	const parsed = await session.api.parseConfigFile(configPath);
	if (parsed.errors.length > 0) throwDiagnostics(session, parsed.errors);

	const canonicalTarget = session.api.getCanonicalFileName(filePath);
	const fileNames = parsed.fileNames.some(
		(name) => session.api.getCanonicalFileName(name) === canonicalTarget,
	)
		? parsed.fileNames
		: [...parsed.fileNames, filePath];

	return { fileNames, options: parsed.options };
}

async function createProjectView(
	session: Session,
	config: ProjectConfig,
	filePath: string,
): Promise<ProjectView> {
	const program = await session.api.createProgram(config.fileNames, config.options);
	const sourceFile = await program.getSourceFile(filePath);
	if (sourceFile === undefined) throw new Error(`Could not load source file: ${filePath}`);

	return { ...session, checker: program.getProject().checker, program, sourceFile };
}

async function validateProject(view: ProjectView): Promise<void> {
	const { program, sourceFile } = view;
	const groups = await Promise.all([
		program.getConfigFileParsingDiagnostics(),
		program.getProgramDiagnostics(),
		program.getGlobalDiagnostics(),
		program.getSyntacticDiagnostics(sourceFile.fileName),
		program.getSemanticDiagnostics(sourceFile.fileName),
	]);
	const diagnostics = groups.flat();
	if (diagnostics.length > 0) throwDiagnostics(view, diagnostics);
}

function throwDiagnostics(session: Session, diagnostics: ReadonlyArray<Diagnostic>): never {
	throw new Error(session.compiler.api.formatDiagnostics(diagnostics, session.api).trimEnd());
}

async function resolveSymbol(view: ProjectView, symbol: Symbol): Promise<Symbol> {
	return symbol.flags & view.compiler.api.SymbolFlags.Alias
		? view.checker.getAliasedSymbol(symbol)
		: symbol;
}

async function typeAliasDeclaration(
	view: Session,
	symbol: Symbol,
): Promise<TypeAliasDeclaration | undefined> {
	return symbol.declarations.find(view.compiler.ast.isTypeAliasDeclaration.Handle)?.resolve();
}

async function resolveAlias(
	view: ProjectView,
	aliasName: string,
): Promise<{ declaration: TypeAliasDeclaration; symbol: Symbol }> {
	const localSymbol = await view.checker.resolveName(
		aliasName,
		view.compiler.api.SymbolFlags.Type,
		view.sourceFile,
		false,
	);
	if (localSymbol === undefined)
		throw new Error(
			`Type alias "${aliasName}" is not accessible at the top level of ${view.sourceFile.fileName}.`,
		);

	const symbol = await resolveSymbol(view, localSymbol);
	const declaration = await typeAliasDeclaration(view, symbol);
	if (declaration === undefined)
		throw new Error(
			`"${aliasName}" is not a type alias accessible at the top level of ${view.sourceFile.fileName}.`,
		);

	return { declaration, symbol };
}

function findOutputAlias(view: ProjectView, name: string): TypeAliasDeclaration {
	const { isTypeAliasDeclaration } = view.compiler.ast;
	const declaration = view.sourceFile.statements.find(
		(statement): statement is TypeAliasDeclaration =>
			isTypeAliasDeclaration(statement) && statement.name.text === name,
	);
	if (declaration === undefined)
		throw new Error('Internal error: generated output alias was not found.');
	return declaration;
}

async function createTargetTypeParameters(
	view: ProjectView,
	declaration: TypeAliasDeclaration,
): Promise<ReadonlyArray<TypeParameterDeclaration> | undefined> {
	if (declaration.typeParameters === undefined) return undefined;

	return Promise.all(
		declaration.typeParameters.map(async (parameter) => {
			const type = await view.checker.getTypeAtLocation(parameter);
			return (
				(type.isTypeParameter()
					? await view.checker.typeParameterToDeclaration(
							type,
							view.sourceFile,
							view.flags,
						)
					: undefined) ?? parameter
			);
		}),
	);
}

async function configuredTypeRoots(
	session: Session,
	config: ProjectConfig,
	containingFile: string,
): Promise<Array<string>> {
	const names = config.options.types ?? [];
	if (names.length === 0) return [];

	const resolver = await session.api.createModuleResolver(config.options);
	const fileNames = await Promise.all(
		names.map(
			async (name) =>
				(await resolver.resolveTypeReferenceDirective(name, containingFile))
					.resolvedTypeReferenceDirective?.resolvedFileName,
		),
	);
	await resolver.dispose();
	return fileNames.filter((fileName): fileName is string => fileName !== undefined).map(dirname);
}

function isInside(filePath: string, directory: string): boolean {
	const path = relative(resolve(directory), resolve(filePath));
	return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

async function isConfiguredAmbientSymbol(
	view: ProjectView,
	typeRoots: ReadonlyArray<string>,
	symbol: Symbol,
): Promise<boolean> {
	for (const handle of symbol.declarations) {
		const metadata = await view.program.getSourceFileMetadataByPath(handle.path);
		if (metadata?.isDefaultLibrary === true) return true;
		if (typeRoots.some((root) => isInside(handle.path, root))) return true;
	}
	return false;
}

async function referenceSymbol(view: ProjectView, node: Node): Promise<Symbol | undefined> {
	const { isImportTypeNode, isTypeReferenceNode } = view.compiler.ast;
	const name = isTypeReferenceNode(node)
		? node.typeName
		: isImportTypeNode(node)
			? node.qualifier
			: undefined;
	if (name === undefined) return undefined;
	const symbol = await view.checker.getSymbolAtLocation(name);
	return symbol === undefined ? undefined : resolveSymbol(view, symbol);
}

function aliasIdentity(view: Session, declaration: TypeAliasDeclaration): string {
	return `${view.api.getCanonicalFileName(declaration.getSourceFile().fileName)}:${declaration.pos}:${declaration.end}`;
}

async function aliasDependencies(
	view: ProjectView,
	declaration: TypeAliasDeclaration,
): Promise<Set<Symbol>> {
	const dependencies = new Set<Symbol>();

	async function visit(node: Node): Promise<void> {
		const symbol = await referenceSymbol(view, node);
		if (symbol !== undefined && (await typeAliasDeclaration(view, symbol)) !== undefined)
			dependencies.add(symbol);
		for (const child of node.childrenIter()) await visit(child);
	}

	await visit(declaration.type);
	return dependencies;
}

function createAliasClassifiers(view: ProjectView): {
	isRecursiveAlias: (symbol: Symbol) => Promise<boolean>;
} {
	const recursiveCache = new Map<Symbol, boolean>();

	async function reachesAlias(
		current: Symbol,
		target: Symbol,
		visiting: Set<Symbol>,
	): Promise<boolean> {
		if (visiting.has(current)) return false;
		const declaration = await typeAliasDeclaration(view, current);
		if (declaration === undefined) return false;

		const nextVisiting = new Set(visiting).add(current);
		for (const dependency of await aliasDependencies(view, declaration))
			if (dependency === target || (await reachesAlias(dependency, target, nextVisiting)))
				return true;

		return false;
	}

	async function isRecursiveAlias(symbol: Symbol): Promise<boolean> {
		const cached = recursiveCache.get(symbol);
		if (cached !== undefined) return cached;
		const recursive = await reachesAlias(symbol, symbol, new Set());
		recursiveCache.set(symbol, recursive);
		return recursive;
	}

	return { isRecursiveAlias };
}

async function expandType(
	view: ProjectView,
	declaration: TypeAliasDeclaration,
	node: TypeNode,
): Promise<TypeNode | undefined> {
	const type = await view.checker.getTypeAtLocation(node);
	return view.checker.typeToTypeNode(
		type,
		declaration,
		view.flags | view.compiler.api.NodeBuilderFlags.InTypeAlias,
	);
}

// oxlint-disable-next-line @typescript-eslint/max-params
async function planExpansions(
	view: ProjectView,
	declaration: TypeAliasDeclaration,
	targetSymbol: Symbol,
	typeRoots: ReadonlyArray<string>,
	previouslyUnfoldedRecursiveAliases: ReadonlySet<string>,
): Promise<ExpansionPlan> {
	const { isImportTypeNode, isIndexedAccessTypeNode, isTypeReferenceNode } = view.compiler.ast;
	const { isRecursiveAlias } = createAliasClassifiers(view);
	const plan: ExpansionPlan = {
		changed: false,
		readonlyArrays: new Map(),
		replacements: new Map(),
		unfoldedRecursiveAliases: new Set(),
	};

	async function planChildren(node: Node): Promise<void> {
		for (const child of node.childrenIter()) await planNode(child);
	}

	async function planNode(node: Node): Promise<void> {
		if (isIndexedAccessTypeNode(node)) {
			const expanded = await expandType(view, declaration, node);
			if (expanded !== undefined) {
				plan.changed = true;
				plan.replacements.set(node, expanded);
				return;
			}
		}

		if (!isTypeReferenceNode(node) && !isImportTypeNode(node)) return planChildren(node);

		const symbol = await referenceSymbol(view, node);
		if (symbol === undefined || symbol === targetSymbol) return planChildren(node);

		const ambient = await isConfiguredAmbientSymbol(view, typeRoots, symbol);
		const helper = ambient && HELPER_TYPES.has(symbol.name);
		if (helper && symbol.name === 'ReadonlyArray' && node.typeArguments?.length === 1) {
			plan.changed = true;
			plan.readonlyArrays.set(node, node.typeArguments[0]);
			return planNode(node.typeArguments[0]);
		}
		if (ambient && !helper) return planChildren(node);

		const alias = await typeAliasDeclaration(view, symbol);
		let recursiveIdentity: string | undefined;
		if (alias !== undefined) {
			const recursive = await isRecursiveAlias(symbol);
			recursiveIdentity = recursive ? aliasIdentity(view, alias) : undefined;
			if (
				recursiveIdentity !== undefined &&
				previouslyUnfoldedRecursiveAliases.has(recursiveIdentity)
			)
				return planChildren(node);
		} else if (!helper) return planChildren(node);

		const expanded = await expandType(view, declaration, node);
		if (expanded === undefined) return planChildren(node);

		plan.changed = true;
		if (recursiveIdentity !== undefined) plan.unfoldedRecursiveAliases.add(recursiveIdentity);
		plan.replacements.set(node, expanded);
	}

	await planNode(declaration.type);
	return plan;
}

function memberType(view: Session, member: ObjectMember): TypeNode {
	const { SyntaxKind, factory, isPropertySignatureDeclaration } = view.compiler.ast;
	if (isPropertySignatureDeclaration(member)) return member.type as TypeNodeBase;
	return factory.createFunctionTypeNode(
		member.typeParameters,
		member.parameters,
		member.type ?? factory.createKeywordTypeNode(SyntaxKind.AnyKeyword),
	);
}

function combineIntersection(view: Session, node: IntersectionTypeNode): TypeNode {
	const {
		factory,
		isMethodSignatureDeclaration,
		isPropertyNameLiteral,
		isPropertySignatureDeclaration,
		isTypeLiteralNode,
	} = view.compiler.ast;
	const isPureObject = (participant: TypeNode): participant is PureObjectLiteral =>
		isTypeLiteralNode(participant) &&
		participant.members.every(
			(member) =>
				isPropertySignatureDeclaration(member) || isMethodSignatureDeclaration(member),
		);

	const objects: Array<PureObjectLiteral> = [];
	const rest: Array<TypeNode> = [];
	let insertAt = 0;
	for (const participant of node.types)
		if (isPureObject(participant)) {
			if (objects.length === 0) insertAt = rest.length;
			objects.push(participant);
		} else rest.push(participant);

	if (objects.length < 2) return node;

	const members: Array<ObjectMember> = [];
	const positions = new Map<string, number>();
	for (const object of objects)
		for (const member of object.members) {
			const key = isPropertyNameLiteral(member.name) ? member.name.text : undefined;
			const at = key === undefined ? undefined : positions.get(key);
			if (at === undefined) {
				if (key !== undefined) positions.set(key, members.length);
				members.push(member);
				continue;
			}

			const previous = members[at];
			members[at] = factory.createPropertySignatureDeclaration(
				previous.modifiers,
				previous.name,
				previous.postfixToken,
				factory.createIntersectionTypeNode([
					memberType(view, previous),
					memberType(view, member),
				]),
			);
		}

	const merged = factory.createTypeLiteralNode(members);
	if (rest.length === 0) return merged;
	rest.splice(insertAt, 0, merged);
	return factory.createIntersectionTypeNode(rest);
}

function applyPlan(view: ProjectView, root: TypeNode, plan: ExpansionPlan): ExpansionResult {
	const { SyntaxKind, factory, isIntersectionTypeNode, isTypeNode, visitEachChild, visitNode } =
		view.compiler.ast;
	let changed = plan.changed;

	const visitor = (node: Node): Node | undefined => {
		const replacement = plan.replacements.get(node);
		if (replacement !== undefined) return replacement;

		const argument = plan.readonlyArrays.get(node);
		if (argument !== undefined)
			return factory.createTypeOperatorNode(
				SyntaxKind.ReadonlyKeyword,
				factory.createArrayTypeNode(visitNode(argument, visitor, isTypeNode) ?? argument),
			);

		if (isIntersectionTypeNode(node)) {
			const combined = combineIntersection(view, visitEachChild(node, visitor));
			if (combined !== node) changed = true;
			return combined;
		}

		return visitEachChild(node, visitor);
	};

	return {
		changed,
		type: visitNode(root, visitor, isTypeNode) ?? root,
		unfoldedRecursiveAliases: plan.unfoldedRecursiveAliases,
	};
}

async function printAlias(
	view: Session,
	name: string,
	typeParameters: ReadonlyArray<TypeParameterDeclaration> | undefined,
	type: TypeNode,
): Promise<string> {
	const { factory } = view.compiler.ast;
	return view.api.printer.printNode(
		factory.createTypeAliasDeclaration(
			undefined,
			factory.createIdentifier(name),
			typeParameters,
			type,
		),
	);
}

async function uniqueOutputAlias(view: ProjectView): Promise<string> {
	const { SymbolFlags } = view.compiler.api;
	let name = OUTPUT_ALIAS_BASE;
	let suffix = 2;
	while (
		(await view.checker.resolveName(name, SymbolFlags.Type, view.sourceFile, false)) !==
		undefined
	) {
		name = `${OUTPUT_ALIAS_BASE}${suffix}`;
		suffix += 1;
	}
	return name;
}

async function inspectType(compiler: Compiler, options: CliOptions): Promise<string> {
	const sourceText = await readFile(options.filePath, 'utf8');
	const { NodeBuilderFlags } = compiler.api;
	const { serverFS } = compiler.fs;
	let overlay: string | undefined;

	const api: API = new compiler.api.API({
		fs: {
			directoryExists: serverFS.useOS,
			fileExists: serverFS.useOS,
			getAccessibleEntries: serverFS.useOS,
			readFile: (name): string | typeof serverFS.useOS =>
				overlay !== undefined &&
				api.getCanonicalFileName(name) === api.getCanonicalFileName(options.filePath)
					? overlay
					: serverFS.useOS,
			realpath: serverFS.useOS,
			removeFile: serverFS.useOS,
			stat: serverFS.useOS,
			writeFile: serverFS.useOS,
		},
	});
	const session: Session = {
		api,
		compiler,
		flags:
			NodeBuilderFlags.NoTruncation |
			NodeBuilderFlags.UseStructuralFallback |
			NodeBuilderFlags.UseSingleQuotesForStringLiteralType,
	};

	try {
		const config = await loadProjectConfig(session, options.filePath);
		const initialView = await createProjectView(session, config, options.filePath);
		await validateProject(initialView);

		const target = await resolveAlias(initialView, options.aliasName);
		const initialType =
			api.getCanonicalFileName(target.declaration.getSourceFile().fileName) ===
			api.getCanonicalFileName(options.filePath)
				? target.declaration.type
				: await initialView.checker.typeToTypeNode(
						await initialView.checker.getDeclaredTypeOfSymbol(target.symbol),
						initialView.sourceFile,
						session.flags | NodeBuilderFlags.InTypeAlias,
					);
		if (initialType === undefined)
			throw new Error(`Could not resolve type alias "${options.aliasName}".`);

		const [outputAlias, targetTypeParameters, typeRoots] = await Promise.all([
			uniqueOutputAlias(initialView),
			createTargetTypeParameters(initialView, target.declaration),
			configuredTypeRoots(session, config, options.filePath),
		]);
		let output = await printAlias(initialView, outputAlias, targetTypeParameters, initialType);
		let finalType = initialType;
		const unfoldedRecursiveAliases = new Set<string>();

		for (let depth = 0; depth < options.maxDepth; depth += 1) {
			overlay = `${sourceText}\n${output}\n`;
			const view = await createProjectView(session, config, options.filePath);
			const declaration = findOutputAlias(view, outputAlias);
			const targetSymbol = (await resolveAlias(view, options.aliasName)).symbol;
			const plan = await planExpansions(
				view,
				declaration,
				targetSymbol,
				typeRoots,
				unfoldedRecursiveAliases,
			);
			const result = applyPlan(view, declaration.type, plan);
			finalType = result.type;
			output = await printAlias(view, outputAlias, targetTypeParameters, finalType);
			for (const identity of result.unfoldedRecursiveAliases)
				unfoldedRecursiveAliases.add(identity);
			if (!result.changed) break;
		}

		return await printAlias(session, options.aliasName, targetTypeParameters, finalType);
	} finally {
		await api.close();
	}
}

try {
	const options = parseArguments(process.argv.slice(2));
	process.stdout.write(`${await inspectType(await loadCompiler(), options)}\n`);
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	process.stderr.write(`${message}\n`);
	process.exitCode = 1;
}
