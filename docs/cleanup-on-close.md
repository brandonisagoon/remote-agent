# Remove a worktree when its issue closes

`cleanupOnClose` is the only way the server removes anything a task made. Without it, closing an issue or a task leaves the worktree and everything it started.

A repository whose worktrees come from its own `worktreeCommand` can let a closed issue remove them. The setting is off by default. Committing it is the owner's approval for that repository.

```json
{
  "cleanupOnClose": {
    "command": ["bun", "scripts/cli.ts", "worktree", "delete"],
    "ignoreProcesses": ["mount-helper"]
  }
}
```

It applies only to tasks whose worktree `worktreeCommand` created, so it needs external tooling (`repositories.<id>.tooling`), which is what creates tasks. When their issue moves to a completed or canceled status, the server queues a cleanup that:

1. Waits for a running turn, for the env to finish being created, or for the owner to lift a pause. Queued messages do not start meanwhile.
2. Reads the issue again and stops if it was reopened.
3. Closes the task and its sessions. This is permanent: if the issue is reopened after this point, the env stays but needs a new session.
4. Refuses to continue while a process has the worktree open, except executables named in `ignoreProcesses`.
5. Runs `<command> <branch>` from the checkout root, without a shell, for up to 15 minutes. The server never deletes anything itself.

If `worktreeCommand` failed, the server can't tell whether the env on that branch is its own, so it removes nothing. Remove what's left of it by hand.

The command must save unmerged work before removing anything, be safe to rerun, and stop what it owns, such as the app and file mounts. The server does not stop the app first. Name those processes in `ignoreProcesses`, or step 4 will refuse.

A failure is retried after 5 minutes, 30 minutes and 2 hours, then reported on the issue with the command's last lines. Closing the issue again starts over. The result is a `completion-close-cleanup` receipt in `GET /api/tasks/:taskId/completion`.

The close must reach the server: a repository routed by `linear.userId` only sees status changes made by those users.
