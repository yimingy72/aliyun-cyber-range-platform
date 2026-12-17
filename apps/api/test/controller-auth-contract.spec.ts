import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const publicControllers = new Set([
  'app.controller.ts',
  'identity/learner-auth.controller.ts',
  // One-time HMAC bootstrap token exchange for newly booted container host VMs (no user JWT).
  'container-runtime/container-host-bootstrap.controller.ts',
]);
const routeDecorators = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'All', 'Head', 'Options']);

function decorators(node: ts.ClassDeclaration | ts.MethodDeclaration) {
  return (ts.getDecorators(node) ?? []).flatMap(decorator =>
    ts.isCallExpression(decorator.expression) ? [decorator.expression] : []);
}

function hasGuard(calls: readonly ts.CallExpression[]) {
  return calls.some(call => ts.isIdentifier(call.expression) && call.expression.text === 'UseGuards'
    && call.arguments.some(argument => ts.isIdentifier(argument) && argument.text === 'AdminAuthGuard'));
}

function unguardedRoutes(source: string) {
  const file = ts.createSourceFile('controller.ts', source, ts.ScriptTarget.Latest, true);
  const missing: string[] = [];
  for (const node of file.statements) {
    if (!ts.isClassDeclaration(node)) continue;
    const calls = decorators(node);
    if (!calls.some(call => ts.isIdentifier(call.expression) && call.expression.text === 'Controller') || hasGuard(calls)) continue;
    for (const method of node.members) {
      if (!ts.isMethodDeclaration(method)) continue;
      const methodCalls = decorators(method);
      if (methodCalls.some(call => ts.isIdentifier(call.expression) && routeDecorators.has(call.expression.text)) && !hasGuard(methodCalls)) {
        missing.push(`${node.name?.text}.${method.name.getText(file)}`);
      }
    }
  }
  return missing;
}

function controllerFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? controllerFiles(path) : entry.name.endsWith('.controller.ts') ? [path] : [];
  });
}

describe('HTTP controller authentication coverage', () => {
  it('requires AdminAuthGuard on each real route outside the explicit public controllers', () => {
    const root = join(__dirname, '../src');
    for (const path of controllerFiles(root)) {
      if (publicControllers.has(relative(root, path).replaceAll('\\', '/'))) continue;
      expect({ path: relative(root, path), missing: unguardedRoutes(readFileSync(path, 'utf8')) }).toEqual({
        path: relative(root, path), missing: [],
      });
    }
  });

  it('detects an unguarded route even when another handler has duplicate guards or a comment names the guard', () => {
    expect(unguardedRoutes(`
      @Controller('admin/fixture')
      export class Fixture {
        @Get('guarded')
        @UseGuards(AdminAuthGuard)
        @UseGuards(AdminAuthGuard)
        guarded() {}
        @Post('unguarded')
        // @UseGuards(AdminAuthGuard)
        unguarded() {}
      }
    `)).toEqual(['Fixture.unguarded']);
  });

  it('accepts class guards in either decorator order and independently guarded methods', () => {
    expect(unguardedRoutes(`
      @UseGuards(AdminAuthGuard)
      @Controller('admin/class')
      class ClassGuard { @Get() read() {} }
      @Controller('admin/method')
      class MethodGuard { @UseGuards(AdminAuthGuard) @Options() read() {} }
    `)).toEqual([]);
  });
});
