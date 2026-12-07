# ZCode may index only 200 stored sessions per directory

The ZCode CLI seeds a cold index with up to 200 stored sessions per directory.
Paseo filters and sorts within the rows returned by the index. These limits
are based on the ZCode V4 source.

Revisit when ZCode seeds a cold index with more than 200 stored sessions per directory.
