## What's Changed

Pre-release based on siganberg's v0.1.67, with a retractable tool rack added. Not part of the upstream release. Needs ncSender 2.0.221 or newer (Pro 2.0.304 or newer), like v0.1.67.

### New in this pre-release
- Brings in upstream v0.1.59 to v0.1.67: Cup rack approach speed, routes that stay inside the machine travel, Retry after a missed pickup runs the pickup again, Custom layout keepout and routing fixes, the new manual-tool prompt layout, and the Rack Slider / Cover output.
- The Moving tool rack and upstream's Rack Slider / Cover cannot both be set up: the settings page refuses to save both, and with the Moving tool rack on the slider output is ignored. Use the Moving tool rack when the tool setter is on the rack; the slider does not open the rack for $TLS or Measure All Tools.

### Also in this pre-release, compared with v0.1.67
- Retractable tool rack. A Moving tool rack switch in the Advanced tab extends the rack before a change reaches a rack slot and retracts it afterwards, and keeps it out for $TLS and Measure All Tools. Two optional end-stop sensors confirm that the rack is out and that it is back; a miss stops with Re-check, then Abort only.
- The spindle must be empty before anything is loaded, even when the tool was taken out by hand. A tool still in the spindle stops the change with a Spindle Not Empty dialog.
- Tool left in the spindle. A change that starts from an empty spindle reads the tool sensor first and stops with a dialog if a tool is still seated, for example after a restart.
- The new rack and tool dialogs are short plain text without buttons, so they show on the ncSender wireless pendant.
- The rack and these two tool checks work with wired inputs only.

### Bug Fixes
- With taper blow on, the drawbar no longer closes before the spindle has lifted off the holder after an unload. It could pick the released tool straight back up. Still present in upstream v0.1.67.

### Setup note
The tool sensor must read LOW with a tool in the spindle and HIGH when it is empty. If yours is wired the other way round, invert that input in grblHAL with $370.
