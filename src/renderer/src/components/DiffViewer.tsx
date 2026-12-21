import React from 'react'

export const DiffViewer: React.FC<{ diff: string }> = ({ diff }) => {
  const lines = diff.split(/\r?\n/)
  return (
    <div className="diff-box">
      {lines.map((line, idx) => {
        let cls = 'diff-line'
        if (line.startsWith('+') && !line.startsWith('+++')) cls += ' diff-add'
        else if (line.startsWith('-') && !line.startsWith('---')) cls += ' diff-del'
        else if (line.startsWith('@@')) cls += ' diff-hunk'
        return (
          <div key={idx} className={cls}>
            <span className="diff-gutter">{idx + 1}</span>
            <span>{line || ' '}</span>
          </div>
        )
      })}
    </div>
  )
}
