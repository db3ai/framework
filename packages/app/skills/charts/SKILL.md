---
name: charts
description: Choosing and designing charts that answer a question - the right chart type, colour, axes, labels, tooltips, and light and dark themes. Use when showing numbers over time, comparisons, parts of a whole or distributions in an app.
---

# Charts

A chart answers one question. Decide the question first; the title states the answer ("Sign-ups doubled after the launch"), and the chart is the evidence.

## Choosing a chart

- Change over time: a line chart (an area chart for one series that adds up).
- Comparing categories: a bar chart, horizontal when labels are long, sorted by value unless the order means something.
- Parts of a whole: a stacked bar, or a donut only for two to four parts.
- A single number with context: a big number with a comparison and a sparkline, not a gauge.
- Distribution: a histogram. Relationship between two measures: a scatter plot.
- Exact values people will look up: a table, not a chart.

## Design

- Few series: up to about five colours. Beyond that, highlight one or two and grey the rest, or split into small charts.
- Colour has meaning: one colour per series, kept the same across the app; red only for bad or errors. Pick colours that differ in lightness too, so they work for colour-blind readers and in greyscale.
- Label directly at the end of a line or on the bar rather than with a distant legend when you can.
- Axes: start bar charts at zero; label units; use few gridlines in a light colour; format ticks (1k, 2k; Jan, Feb).
- Tooltips show the exact value, the series and the date, formatted for people.
- Show the period and when the data was last updated. Missing data is a gap, not a zero.

## Light and dark

Define chart colours as tokens with light and dark values. Check gridlines, labels and series colours for contrast against both backgrounds.

## Accessibility

Give each chart a text alternative: a title and a one-sentence summary of what it shows, and a table of the data for screen readers or a "Show data" toggle.
