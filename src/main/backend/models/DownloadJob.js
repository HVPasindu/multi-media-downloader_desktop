import { DataTypes } from 'sequelize'
import { getRetainedTransfer } from '../coreModules/liveProgress/transferContinuity.js'

export default function defineDownloadJob(sequelize) {
  const DownloadJob = sequelize.define(
    'DownloadJob',
    {
      id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true
      },
      media_id: {
        type: DataTypes.INTEGER,
        allowNull: false
      },
      source_type: {
        type: DataTypes.STRING(20),
        allowNull: false,
        defaultValue: 'link'
      },
      output_format: {
        type: DataTypes.STRING(10),
        allowNull: false,
        validate: {
          isIn: [['mp4', 'mp3']]
        }
      },
      quality: {
        type: DataTypes.STRING(30)
      },
      video_download_mode: {
        type: DataTypes.STRING(10),
        allowNull: true,
        validate: {
          isIn: [['editing', 'original']]
        }
      },
      audio_bitrate_kbps: {
        type: DataTypes.INTEGER
      },
      status: {
        type: DataTypes.STRING(30),
        allowNull: false,
        defaultValue: 'queued'
      },
      progress: {
        type: DataTypes.FLOAT,
        allowNull: false,
        defaultValue: 0
      },
      downloaded_bytes: {
        type: DataTypes.BIGINT,
        allowNull: false,
        defaultValue: 0
      },
      total_bytes: {
        type: DataTypes.BIGINT,
        allowNull: true
      },
      total_bytes_is_estimate: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false
      },
      transfer_checkpoint: {
        type: DataTypes.TEXT,
        allowNull: true
      },
      error_message: {
        type: DataTypes.TEXT
      }
    },
    {
      tableName: 'download_jobs',
      timestamps: true,
      underscored: true
    }
  )
  const toJSON = DownloadJob.prototype.toJSON
  DownloadJob.prototype.toJSON = function () {
    const { transfer_checkpoint, ...job } = toJSON.call(this)
    const retainedTransfer = getRetainedTransfer(this)
    if (retainedTransfer) job.retainedTransfer = retainedTransfer
    return job
  }
  return DownloadJob
}
