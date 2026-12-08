# The cache row needs a model with a known context window

The session metrics show "Cache (last reply)" from the cache usage that ZCode
sends with the context window of a session. ZCode sends no context window for
a model whose configuration names no context window size, which a model of a
personal provider may leave out, so the row is not shown for such a model.
ZCode Desktop shows no cache usage for it either. The totals of the runtime
and the metrics of each turn are shown as usual.

Revisit when ZCode reports the cache usage of a reply apart from the context
window.
