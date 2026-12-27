export declare const BUILD_CHANNELS: readonly ['local', 'release'];

export declare function resolveBuildChannel(env?: NodeJS.ProcessEnv): 'local' | 'release';

export declare function resolveDeployChannel(argv?: string[], env?: NodeJS.ProcessEnv): 'local' | 'release';
