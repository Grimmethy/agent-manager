"""Run by src/reader-announce.js after a branch is pushed: reader_announce.py <branch> <sha>, the task text on stdin. Writes the reader-wanted note when the text asks for a reader."""
import sys

import branch_verdicts as bv

if __name__ == '__main__':
    if bv._asks_for_reader(sys.stdin.read()):
        bv._leave_reader_note(sys.argv[1], sys.argv[2], [bv.READER_HOLD_REASON])
