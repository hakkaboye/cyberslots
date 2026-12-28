import { describe, expect, it } from 'vitest';
import { commandMayWrite, isReadOnlySubagentRole } from './shellMutationRisk';

describe('shellMutationRisk', () => {
  it('treats eslint / oxlint / prettier without write flags as read-only', () => {
    expect(commandMayWrite('eslint src')).toBe(false);
    expect(commandMayWrite('oxlint src/shared')).toBe(false);
    expect(commandMayWrite('prettier --check .')).toBe(false);
    expect(commandMayWrite('eslint --fix src')).toBe(true);
    expect(commandMayWrite('oxlint --fix src')).toBe(true);
    expect(commandMayWrite('prettier --write .')).toBe(true);
    expect(commandMayWrite('prettier -w src/a.ts')).toBe(true);
  });

  it('keeps git -C / sed -i / find -delete / redirection detection intact', () => {
    expect(commandMayWrite('git -C /repo status')).toBe(false);
    expect(commandMayWrite('git -C /repo commit -m x')).toBe(true);
    expect(commandMayWrite('sed -n 1,5p a.ts')).toBe(false);
    expect(commandMayWrite('sed -i s/a/b/ a.ts')).toBe(true);
    expect(commandMayWrite('find . -name "*.ts"')).toBe(false);
    expect(commandMayWrite('find . -delete')).toBe(true);
    expect(commandMayWrite('find . -fprint out.txt')).toBe(true);
    expect(commandMayWrite('find . -fprintf out.txt "%p\\n"')).toBe(true);
    expect(commandMayWrite('find . -fls out.txt')).toBe(true);
    expect(commandMayWrite('sort -o out.txt in.txt')).toBe(true);
    expect(commandMayWrite('sort --output=out.txt in.txt')).toBe(true);
    expect(commandMayWrite('git diff --output=out.txt')).toBe(true);
    expect(commandMayWrite('echo hi > out.txt')).toBe(true);
  });

  it('detects read-only subagent roles with namespace stripping', () => {
    expect(isReadOnlySubagentRole('research')).toBe(true);
    expect(isReadOnlySubagentRole('custom:code-reviewer')).toBe(true);
    expect(isReadOnlySubagentRole('Explore')).toBe(true);
    expect(isReadOnlySubagentRole('builder')).toBe(false);
    expect(isReadOnlySubagentRole(undefined)).toBe(false);
  });
});
