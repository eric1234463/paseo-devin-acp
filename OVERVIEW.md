# Devin CLI

A local Devin ACP provider for Paseo. Choose **Fusion Opus + SWE-2.1**,
**Fusion Neon + SWE-2.1**, **Fusion Astra 6.3 + SWE-2.1**, **SWE-2.1**, or
**SWE-2.1 Ultrafast** (default).
The two SWE entries select standard and ultrafast speed respectively.
The composer's thinking control picks the effort level (Low through Max),
which combines with speed — e.g. ultrafast + High is `swe-2-1-high-lightning`.

The daemon needs a signed-in Devin CLI on its PATH. Check account availability
and pricing with `devin models`. Install with `paseo plugin install "$PWD"`.
The provider ID is `devin-ultrafast`.

Open the context ring in the agent composer to see context tokens and the Devin
account's daily and weekly allowance with reset times. Context comes from
Devin ACP after a turn. Account quota comes from the CLI login's GetUserStatus
response and is cached by Paseo for up to five minutes.
