declare module 'playwright-core/lib/utilsBundle' {
  export const debug: {
    (namespace: string): ((...args: unknown[]) => void) & { enabled?: boolean };
    enabled(namespace: string): boolean;
    enable?(namespaces: string): void;
    disable?(): string;
  };
}
