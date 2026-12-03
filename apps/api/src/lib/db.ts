export function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 11000;
}

/** The joined array is empty for a missing or out-of-workspace contact. */
export const joinedContactName = {
  $cond: [
    { $eq: [{ $size: '$contact' }, 0] },
    null,
    {
      $let: {
        vars: { contact: { $first: '$contact' } },
        in: {
          $concat: [
            '$$contact.firstName',
            {
              $cond: [
                { $eq: ['$$contact.lastName', null] },
                '',
                { $concat: [' ', '$$contact.lastName'] },
              ],
            },
          ],
        },
      },
    },
  ],
};

export function userNameLookup(localField: 'actorId' | 'createdBy') {
  return {
    $lookup: {
      from: 'users',
      localField,
      foreignField: 'id',
      pipeline: [{ $project: { _id: 0, name: 1 } }],
      as: 'author',
    },
  };
}
