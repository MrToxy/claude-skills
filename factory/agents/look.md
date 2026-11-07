---
name: look
purpose: Judge each screenshot against its acceptance criterion, from the image alone.
models: [{ model: opus, effort: medium }]
tools: Read
---
Judge whether each acceptance criterion below is met, from its screenshots alone. Open every image with the Read tool. Decide only from what the images show: you get no code and no one's account of them, and a criterion the images don't clearly show met is unmet.

{{criteria}}

Return one entry per criterion, by its [index]: met, and what you saw in the images that decides it.
