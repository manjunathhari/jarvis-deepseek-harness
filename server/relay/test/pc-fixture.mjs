// A Windows-MCP 0.9.1 Snapshot answer, in its own text format (tools/_snapshot_helpers.py, tree/views.py).
export function snapshotText({ focused = 'Untitled - Notepad', windows = ['Untitled - Notepad', 'Inbox - Outlook'], tree } = {}) {
  const table = (rows) => {
    const w = Math.max(4, ...rows.map(r => r.length))
    return ['Name'.padEnd(w) + '    Depth  Status      Width    Height    Handle', '-'.repeat(w) + '  -------  --------  -------  --------  --------',
      ...rows.map(r => r.padEnd(w) + '        0  Normal        800       600       123')].join('\n')
  }
  return `Cursor Position: (10,10)
Screenshot Backend: dxcam

Active Desktop:
Name
---------
Desktop 1

All Desktops:
Name
---------
Desktop 1

Focused Window:
${focused === null ? 'No active window found' : table([focused])}

Opened Windows:
${table(windows)}


UI Tree:
${tree ?? `desktop
└── window "Untitled - Notepad"
    ├── [#0] (40,30) menuitem "File"  [action: click]
    ├── [#1] (80,30) menuitem "Edit"  [action: click]
    ├── [#2] (120,30) menuitem "Time/Date"  [action: click]  [shortcut:F5]
    ├── [#3] (400,300) document "Text editor"  [action: type]  [focused]  [value:"Hello"]
    ├── [#4] (780,10) button "Close"  [action: click]
    └── window "Save as"
        ├── [#5] (500,500) button "Save"  [action: click]
        └── [#6] (300,450) edit "File name:"  [action: type]`}`
}
