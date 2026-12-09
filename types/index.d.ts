declare module 'claude-code' {
  interface PluginState {
    'long-task-progress': { tick: Shaped<number> }
  }
}
