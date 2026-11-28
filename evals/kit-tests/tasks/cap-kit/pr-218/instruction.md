Two issues occur in `ops/bootstrap.py` when an admin imports the release's notebook through the Databricks workspace UI:
1. Importing a Python notebook through the UI makes two harmless edits compared to the file in the release zip:
   - It inserts an environment header block directly after line 0 (`# Databricks notebook source`): `# /// script`, `# [tool.databricks.environment]`, `# environment_version = "<digits>"`, `# ///`.
   - It converts `# MAGIC %python` cells into plain Python cells.
   Update `same_notebook(source, kit)` so both UI transformations (along with CRLF / trailing newline differences) are normalized before comparing against the release's `ops/bootstrap.py`:
   - Only strip the `# /// script` ... `# ///` block if it appears right after line 0 AND contains **exactly** those two lines (`# [tool.databricks.environment]` and `# environment_version = "<digits>"`). Any extra lines (such as `dependencies`) must cause `same_notebook()` to reject it.
   - Only unwrap `# MAGIC %python` cells; leave `# MAGIC %md` and other magic cells intact so altering them still causes `same_notebook()` to return `False`.
2. In the top-level widgets cell (`if "dbutils" in globals():`), catch exceptions from `make_widgets(...)` and print only the exception class name (never its message, which could carry a response body).

The repository is in /app.
