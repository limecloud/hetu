/*!
Fish and PowerShell terminal integration (17fb16cbe82).
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
export const fishStartup = `function __hetu_cwd_report --on-event fish_prompt
  if not set -q __hetu_cwd_reported; or test "$PWD" != "$__hetu_cwd_reported"
    set -g __hetu_cwd_encoded (string escape --style=url -- "$PWD")
    set -g __hetu_cwd_reported "$PWD"
  end
  builtin printf '\\033]7;file://localhost%s\\007' "$__hetu_cwd_encoded"
end

# An unknown feature returns 2 and an explicitly disabled feature returns 1.
builtin status test-feature mark-prompt
if builtin test $status -eq 2
  function __hetu_command_start --on-event fish_preexec
    builtin printf '\\033]133;C\\007'
  end
  function __hetu_command_finish --on-event fish_postexec
    builtin printf '\\033]133;D;%s\\007' $status
  end
  function __hetu_prompt_start --on-event fish_prompt
    builtin printf '\\033]133;A\\007'
  end
end`;

export const powerShellStartup = `if ($ExecutionContext.SessionState.LanguageMode -eq "FullLanguage" -and
    ((-not (Test-Path variable:global:__HetuOsc133State)) -or
     $null -eq $Global:__HetuOsc133State.OriginalPrompt)) {
    # Wrap the user's final prompt/readline state; do not source profiles here.

    # Preserve Windows CJK output by keeping ConPTY on UTF-8 without bypassing
    # profile loading or execution-policy checks.
    try {
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
        [Console]::InputEncoding = [System.Text.UTF8Encoding]::new()
        $OutputEncoding = [Console]::OutputEncoding
    } catch { Write-Error $_ -ErrorAction Continue }

    $Global:__HetuOsc133State = @{
        OriginalPrompt = $function:prompt
        OriginalReadLine = $function:PSConsoleHostReadLine
        HasSeenPrompt = $false
        HasPSReadLine = $null -ne (Get-Module -Name PSReadLine)
        Esc = [char]27
        Bel = [char]7
    }

    function Global:prompt {
        # Capture FIRST; any other expression can clobber PowerShell's success bit.
        $fakeExitCode = [int](!$global:?)
        Set-StrictMode -Off
        $result = ""

        if ($PWD.Provider.Name -eq 'FileSystem') {
            $cwdPath = $PWD.ProviderPath
            if ([System.IO.Path]::DirectorySeparatorChar -eq [char]92) {
                $cwdPath = $cwdPath.Replace([char]92, [char]47)
                $cwdPath = $cwdPath -replace '^//[?.]/UNC/', '//' -replace '^//[?.]/(?=[A-Za-z]:/)', ''
            }
            if ($cwdPath -match '^[A-Za-z]:/') { $cwdPath = '/' + $cwdPath }
            $cwdPath = ($cwdPath.Split('/') | ForEach-Object { [System.Uri]::EscapeDataString($_) }) -join '/'
            $result += "$($Global:__HetuOsc133State.Esc)]7;file://localhost$cwdPath$($Global:__HetuOsc133State.Bel)"
        }

        # Emit D from prompt, not readline state. Some profile setups bypass
        # PSConsoleHostReadLine; the consumer only needs completion.
        if ($Global:__HetuOsc133State.HasSeenPrompt) {
            $result += "$($Global:__HetuOsc133State.Esc)]133;D;$fakeExitCode$($Global:__HetuOsc133State.Bel)"
        }
        $Global:__HetuOsc133State.HasSeenPrompt = $true

        $result += "$($Global:__HetuOsc133State.Esc)]133;A$($Global:__HetuOsc133State.Bel)"
        # Preserve the previous success/failure value for prompts that inspect it.
        if ($fakeExitCode -ne 0) { Write-Error "failure" -ea ignore }
        $result += $Global:__HetuOsc133State.OriginalPrompt.Invoke()
        $result += "$($Global:__HetuOsc133State.Esc)]133;B$($Global:__HetuOsc133State.Bel)"
        $result
    }

    if ($Global:__HetuOsc133State.HasPSReadLine -and
        $null -ne $Global:__HetuOsc133State.OriginalReadLine) {
        function Global:PSConsoleHostReadLine {
            $commandLine = $Global:__HetuOsc133State.OriginalReadLine.Invoke()
            [Console]::Write("$($Global:__HetuOsc133State.Esc)]133;C$($Global:__HetuOsc133State.Bel)")
            return $commandLine
        }
    }
}
`.replace(/^[ \t]*#.*\n/gm, "").replace(/^[ \t]+/gm, "");
