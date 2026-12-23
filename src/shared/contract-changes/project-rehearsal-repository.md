`inf:repos:configure` accepts an optional `rehearsalRepository` edit containing the GitHub.com repository's current `sourceOrigin` and `destination`, as `owner/repository` to set it or null to clear it.
A supported repository view returns the configured destination or null when unset; a newer view hides the control when an older home omits the field, and older views ignore the added field.
