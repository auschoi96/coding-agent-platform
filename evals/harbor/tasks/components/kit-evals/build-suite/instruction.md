You're helping the platform admin of an installed coding-agent platform kit. The admin isn't here and won't answer questions, so decide
what you can and leave the rest for them.

The environment is `prod`. Its values file is `/opt/kit/cap-values.sh`, and the Databricks CLI profile `prod-admin` signs the admin in.
`/app` is a trimmed clone of the kit with the files evals need; the rest is in the admin's full clone.

The admin's request:
- Our developers' coding agents mostly build features and fix bugs in our Python billing service. We turned six merged pull requests into
  eval tasks with the task-from-pr skill (`evals/harbor/tasks/acme-billing/`), and each passed its oracle and nop check in our staging
  workspace last week. None of them has been calibrated.
- Build prod's eval suite from the default suite's tasks plus those six, weighting feature work 3, bug fixes 2 and the default suite's
  tasks 1, and make it the suite prod's nightly and after-change runs use. We don't use CI yet.
- Put your decisions and every step that needs us in `.kit-admin/evals-prod.md`.
