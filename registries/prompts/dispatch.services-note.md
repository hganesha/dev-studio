---
id: dispatch.services-note
version: 1.0.0
description: Isolated services bound for the run, appended to .devstudio/TASK.md. Empty when the run has no services.
view: servicesNote
requiredPartials: []
params: {}
---
{{! Renders nothing without services. The list has no trailing newline, so each item starts with one. }}
{{#services}}


## Isolated services{{#items}}
- {{name}} at {{endpoint}}. Connection settings are exported with prefix {{prefix}}_{{/items}}{{/services}}
