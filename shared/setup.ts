// One thing a panel needs. Its state is read from the panel itself, never from what someone clicked,
// except that a step can be skipped, for everyone who uses the panel.
export type SetupStep = { id: string; title: string; why: string; how?: string; href?: string; label?: string; state: 'done' | 'todo' | 'skipped' }
