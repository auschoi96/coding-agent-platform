Two issues occur in `ops/bootstrap.py` when an admin imports the release's notebook through the Databricks workspace UI:
1. Importing a Python notebook through the UI makes two harmless edits compared to the file in the release zip:
   - It inserts an environment header block directly after line 0 (`# Databricks notebook source`): `# /// script`, `# [tool.databricks.environment]`, `# environment_version = "<digits>"`, `# ///`.
   - It converts `# MAGIC %python` cells into plain Python cells (removing `# MAGIC %python` and stripping the leading `# MAGIC ` / `# MAGIC` prefix from lines in those cells).
   Update `same_notebook(source, kit)` so that both of those exact UI transformations (along with CRLF / trailing newline differences) are normalized before comparing against the release's `ops/bootstrap.py`.
   Important constraints:
   - Only strip the `# /// script` ... `# ///` block if it appears right after line 0 AND contains **exactly** those two lines (`# [tool.databricks.environment]` and `# environment_version = "<digits>"`). If the block contains any extra lines (such as `dependencies`), leave it in place so the comparison rejects it.
   - Only unwrap `# MAGIC %python` cells; leave `# MAGIC %md` or other magic cells untouched so altering them still causes `same_notebook()` to return `False`.
2. In the top-level widgets cell (`if "dbutils" in globals():`), wrap the `make_widgets(...)` call in `try ... except Exception as error:` and print only the exception class name (never its message, which could carry a response body).

The repository is in /app.
