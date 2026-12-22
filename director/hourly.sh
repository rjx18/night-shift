#!/usr/bin/env bash
# Wake the director once. Arguments: codor path, channel, director.
exec "$1" post --channel "$2" "@$3 [automated hourly director check; no new instruction from the owner] Review the channel: status, changes and missing handbacks for current assignments. Reconcile only new evidence, fix real stalls, give ready work to free workers and never duplicate an active assignment. Do not implement, repeat tests or send routine status reports."
