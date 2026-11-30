# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub: open the **Security** tab of this repository and choose
**Report a vulnerability**. Include the input that triggers the problem, what happens, and what you expected
to happen. You will get an acknowledgement, and we will keep you informed while a fix is prepared and released.

## Supported versions

Fixes are released for the latest version.

## What counts

This library turns data into SQL, so these are treated as vulnerabilities:

- a document, key, collection name or schema value that changes the structure of a generated statement,
- SQL accepted by `guardQuery` that PostgreSQL then executes as more than one statement or as a write,
- a document that causes another document's data to be lost or altered when loaded.

## What the library does not do

`guardQuery` reduces what untrusted SQL can do; it is not a sandbox. A read query can still call functions,
read any table the connection can see, and use as much time as the server allows. Always run untrusted SQL in a
read-only transaction with a statement timeout, as a role that can only read what it is meant to read.

Options that accept SQL as text, such as `where` in `toJsonQuery`, are inserted as written. Build them from
your own code and pass values as parameters.
