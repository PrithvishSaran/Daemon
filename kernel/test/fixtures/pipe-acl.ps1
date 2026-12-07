param([Parameter(Mandatory = $true)][string]$Name)
# Prints the DACL of a named pipe as "identity|rights|type" lines. Get-Acl cannot read pipe ACLs on
# Windows PowerShell 5.1, so read them from a connected client handle instead.
$client = New-Object System.IO.Pipes.NamedPipeClientStream('.', $Name, [System.IO.Pipes.PipeDirection]::InOut)
$client.Connect(3000)
try {
  $acl = $client.GetAccessControl()
  foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
    "$($rule.IdentityReference.Value)|$($rule.PipeAccessRights)|$($rule.AccessControlType)"
  }
} finally {
  $client.Dispose()
}
