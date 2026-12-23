A call's voice may move through the card stack of the window or phone that started the call: the live push `inf:call:live` gains the kind `move`, naming one of the window's card commands, and the window or phone answers what its run came to on the new request `inf:call:moved`.
The home sends a move only to a window or phone whose connection lists this change, so an older one never hears one and its call's voice is offered no such move.
An older home sends no move and answers no `inf:call:moved`, and a newer window or phone never asks it without a move to answer.
