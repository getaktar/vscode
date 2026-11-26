import esbuild from 'esbuild';

const production = process.argv[2] === 'production';

const context = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  // Provided by VS Code at runtime.
  external: ['vscode'],
  format: 'cjs',
  target: 'node20',
  platform: 'node',
  logLevel: 'info',
  sourcemap: production ? false : 'inline',
  treeShaking: true,
  minify: production,
  outfile: 'dist/extension.js',
});

if (production) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}
