# ZCode's dynamic workflows are unavailable in Paseo sessions

ZCode's dynamic workflows (the `/workflow` command, the `CreateWorkflow` tool and the
`dynamic-workflows` skill) are off in every Paseo session, even for an account that can use them
in ZCode Desktop.

ZCode releases the feature gradually. ZCode Desktop reads whether to offer it from ZCode's client
configuration service and passes the answer to the agent process with
`workspace/updateDynamicWorkflowPolicy`. The agent process keeps the feature off until its host
passes that answer, and the plugin does not pass it. ZCode then leaves `/workflow` out of the
command list and does not expand it. A `/workflow` message reaches the model as plain text, and
the model may do the task with ordinary subagents instead.

Use ZCode Desktop to run a dynamic workflow. In Paseo, ask the agent to delegate the work to
subagents.

Revisit when dynamic workflows are needed in Paseo. Passing the answer before a session opens or
resumes turns the feature on. Paseo would then show a workflow's permission request, its
background work item and the result the agent reports, but not the progress of a run, which ZCode
sends as `workflowRuns` session state.
