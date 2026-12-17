Google takes several accounts, each its own row in `IntegrationsView.integrations`: the first keeps the id `google`, and each further one has an id `google-<slot>`.
`inf:integrations:sign-in` and `inf:integrations:client` take an optional third part, `{ connection: <row id> }` for one Google row or `{ add: true }` for another Google account; without it they mean the first account while it is signed in, and the next account otherwise.
`IntegrationsView.otherAccount` names a Google sign-in held because it came back as another account than its row's, and the new request `inf:integrations:other-account` adds it as its own row or lets it go.
A view whose hello does not list this change gets the first Google row only, no Google entry in `addable` while that row stands, and no `otherAccount`, so an older view draws one Google row as before.
An older home refuses a request with the third part as malformed, and keeps one Google account.
