// oxlint-disable import/no-nodejs-modules
import nb from '../whitepaper.ipynb' with { type: 'json' };
import { resolve } from 'node:path';

type Cell = { cell_type: 'markdown' | 'code'; source: string | Array<string> };
const p = (path: string) => resolve(import.meta.dirname, path);

const md = (nb.cells as Array<Cell>)
	.map((cell) => {
		const src = Array.isArray(cell.source) ? cell.source.join('') : cell.source;
		return cell.cell_type === 'code'
			? `\`\`\`typescript\n${src.trimEnd()}\n\`\`\``
			: src.trimEnd();
	})
	.join('\n\n');

await Bun.write(p('whitepaper.md'), `${md}\n`);
