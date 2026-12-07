// Contract commands the stand-in agent writes, in the hands shell of this machine (HANDS_SHELL):
// a real planner reads the shell from its tool descriptions. Both print True or False and exit 0.

const windows = process.platform === 'win32'

export function fileCheck(name: string): string {
  return windows ? `Test-Path ${name}` : `if [ -f ${name} ]; then echo True; else echo False; fi`
}

export function echoCommand(text: string): string {
  return windows ? `Write-Output ${text}` : `echo ${text}`
}
