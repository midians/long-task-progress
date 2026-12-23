# long-task-progress

A Claude Code mod that shows a side pane of slim progress bars for every task expected to run longer than 30 minutes (tests, renders, scans, batch jobs, helpers), from all of your sessions in one place.

Each bar shows:

- the task name and percent done
- the start time, the expected finish and a "now" marker
- fine print under the bar with measurable progress (files, frames, GB) and the time left
- the session that owns it, when you hover the bar

Times show in 12-hour format (4:05 PM) by default. Click **12h/24h** at the top of the pane to switch to 24-hour format (16:05); the choice applies to every session and is remembered.

Finished bars turn green and stay until you remove them. The small red ✕ left of a task name removes its bar from view. It never stops, pauses or cancels the task.

## How bars appear

You don't need to type a command.

- **Reported tasks:** Claude gets a `report_long_task` tool and is told to use it, unasked, for any work it expects to take over 30 minutes. When Claude gives a `progress_file`, the mod reads the end of that file every 15 seconds and moves the bar from lines like `123/1485` or `1,203 of 1,485`. With `count_lines`, every non-empty line counts as one finished unit.
- **Subagents:** every subagent gets a bar as soon as it starts, named by its task description. Its length is unknown, so the bar slides and shows "running N min". It turns green when the subagent finishes and removes itself 10 minutes later. If the subagent is interrupted or fails, its bar is removed instead; if its session crashed or was closed, another open session removes the bar after about 3 minutes. While its session has other bars running, the subagent's bar sits indented under them; otherwise it is listed like any other bar. Subagent bars do not pop the pane open.
- **Backup bars:** a background job that Claude did not report gets an "auto" bar after it has run for 30 minutes. That bar slides and shows "running N min" until the job ends.

The pane opens by itself when a new bar appears. If you close it, click **Open Task Progress bars** above the prompt box (next to "Open Model Selector" when that mod is installed), or type `/long-tasks`.

## Install

At the prompt of a terminal session:

```
/plugin install long-task-progress --marketplace midians/long-task-progress
```

Answer `y` to add the marketplace, then pick a scope (user scope is the first choice).

From a shell:

```
claude plugin install long-task-progress --marketplace midians/long-task-progress
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `midians/long-task-progress`, then Add plugin.

Sessions that are already open load the mod after the app restarts.
