type TestOptions = {env?: NodeJS.ProcessEnv; args?: string[]};

export function desktopTestSessionEnabled(env?: NodeJS.ProcessEnv): boolean;
export function assertDesktopTestSession(options?: TestOptions): void;
export function assertHeadlessTestSession(options?: TestOptions): void;
