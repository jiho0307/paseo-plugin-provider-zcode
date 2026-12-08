# A plugin reload ends running background work and subagents

Status: reproduced on 2026-12-08 (ZCode CLI 0.18.3, Paseo 0.20.0).

`paseo plugin reload` ends the ZCode process that runs the sessions of this plugin's agents, which
[Record 1](../decisions/0001-one-app-server-process-per-provider-connection.md) keeps one of for
each connection. What was running in those sessions ends with it: a shell that an agent started in
the background, and each subagent it started. An ended subagent shows as interrupted when its
session is opened again.

Paseo can wait for the running subsessions of an agent before it opens a session again after a
plugin changed. That cannot help here. The reload ends the connection with its subsessions first,
and Paseo learns of background shells only through an event that the plugin SDK does not offer.

The conversation stays. The next prompt opens the session again with its timeline, and the model
goes on from what it was told before.

Wait for the background work of running agents to finish before reloading the plugin, or ask the
agent to start it again afterwards.

Revisit when a reload of a plugin keeps the ZCode process of its connections running.
