# API matrix fixes

## Time tracker staff

The create request takes a user ID. The update and delete routes take the generated staff membership ID. The matrix now captures that ID from the create response by matching the requested user. Previously it reused the user ID, and a zero-row update or delete appeared to succeed. Both happy paths still require HTTP 2xx. A missing or other-account membership returns HTTP 404.

## Job types

Job type descriptions are limited to 2,000 characters on create and update. The database column has no declared length limit. The API enforces the limit before writing.
